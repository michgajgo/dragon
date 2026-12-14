import * as THREE from 'three';
import {gridHeight, type HeightGrid} from './islandBuild';

// Impact edits live in the island's local space. Only touched samples need an undo record;
// both mesh resolutions and walking/landing all read the same edited elevation grid.
type Surface={grid:HeightGrid; group:THREE.Group; meshes:THREE.Mesh[]; original:Map<number,number>};
const surfaces:Surface[]=[];
const originals=new Map<THREE.Mesh,THREE.BufferGeometry>();
const scars=new Map<THREE.Mesh,{center:THREE.Vector3;r:number}[]>();
export let groundRevision=0;
export function scorched(x:number,z:number) {
  for(const {grid:g,group,original} of surfaces) {
    if(!original.size)continue;
    const ix=Math.round((x-group.position.x-g.x0)/g.cell),iz=Math.round((z-group.position.z-g.z0)/g.cell);
    if(ix<0||iz<0||ix>=g.nx||iz>=g.nz)continue;
    const id=ix+iz*g.nx;
    if(Math.abs((original.get(id)??g.heights[id])-g.heights[id])>.28)return true;
  }
  return false;
}

export function registerGround(group:THREE.Group, grid:HeightGrid, ...meshes:THREE.Mesh[]) {
  for (const m of meshes) {
    const geometry=m.geometry;
    geometry.setAttribute('burn',new THREE.BufferAttribute(new Uint8Array(geometry.attributes.position.count),1,true));
  }
  surfaces.push({group,grid,meshes,original:new Map()});
}

function refresh(s:Surface,x=0,z=0,r=Infinity) {
  const {cell,nx,heights,x0,z0}=s.grid;
  const norm=new THREE.Vector3();
  for(const {geometry:g} of s.meshes) {
    const {position:p,normal:n,burn}=g.attributes;
    let lo=p.count,hi=-1;
    for(let i=0;i<p.count;i++) {
      const px=p.getX(i),pz=p.getZ(i);
      if(Math.abs(px-x)>r+cell*2 || Math.abs(pz-z)>r+cell*2) continue;
      const id=Math.round((px-x0)/cell)+Math.round((pz-z0)/cell)*nx;
      const y=heights[id];
      if(y<-32) continue;
      if (!isFinite(r) && !s.original.has(id) && !s.original.has(id+1) && !s.original.has(id-1) && !s.original.has(id+nx) && !s.original.has(id-nx)) continue;
      p.setY(i,y);
      norm.set(heights[id-1]-heights[id+1],cell*2,heights[id-nx]-heights[id+nx]).normalize();
      n.setXYZ(i,norm.x,norm.y,norm.z);
      burn.setX(i,Math.min(1,Math.abs((s.original.get(id)??y)-y)*.59));
      lo=Math.min(lo,i); hi=Math.max(hi,i);
    }
    if(hi>=0) for(const a of [p,n,burn] as THREE.BufferAttribute[]) {
      a.addUpdateRange(lo*a.itemSize,(hi-lo+1)*a.itemSize);a.needsUpdate=true;
    }
  }
}

export function excavate(at:THREE.Vector3,power:number) {
  const r=15+power*16;
  for(const s of surfaces) {
    const x=at.x-s.group.position.x,z=at.z-s.group.position.z;
    const {nx,nz,heights,cell,x0,z0}=s.grid;
    const h=gridHeight(s.grid,x,z);
    if(h<-20 || Math.abs(h-at.y)>10+Math.abs(gridHeight(s.grid,x+2,z)-gridHeight(s.grid,x-2,z))+Math.abs(gridHeight(s.grid,x,z+2)-gridHeight(s.grid,x,z-2))) continue;
    const cx=(x-x0)/cell,cz=(z-z0)/cell;
    for(let j=Math.max(1,Math.floor(cz-r/cell));j<=Math.min(nz-2,cz+r/cell);j++) {
      for(let i=Math.max(1,Math.floor(cx-r/cell));i<=Math.min(nx-2,cx+r/cell);i++) {
        const id=i+j*nx, y=heights[id];
        const d=Math.hypot(i-cx,j-cz)*cell/r;
        if(d>=1 || y<-12) continue;
        if(s.group.userData.protectedGround?.(x0+i*cell,z0+j*cell)) continue;
        if(!s.original.has(id)) s.original.set(id,y);
        const ragged=.88+.18*Math.sin(i*21.37+j*9.18);
        const depth=Math.max(0,1-d*d)**2*(r*.48+Math.max(0,y-at.y)*.86);
        const rim=Math.exp(-(((d-.79)/.11)**2))*r*.085;
        heights[id]=Math.max(-15,y+ragged*(rim-depth));
      }
    }
    refresh(s,x,z,r); groundRevision++; return;
  }
  // Landmarks (arches and columns) are independent meshes in the island group.
  for (const s of surfaces) for (const obj of s.group.children) {
    if(obj instanceof THREE.Mesh && obj.material.name==='rock' && dent(obj,at,power)) return;
  }
}

// Break the surface inward along the local normal. Clone only on the first hit, so
// variants of a sea stack don't acquire identical scars. Keep a rough fractured rim.
export function dent(mesh:THREE.Mesh,at:THREE.Vector3,power:number,shared=false) {
  mesh.updateWorldMatrix(true,false);
  const center=mesh.worldToLocal(at.clone());
  const src=mesh.geometry;
  src.computeBoundingSphere();
  if(src.boundingSphere!.distanceToPoint(center)>16) return false;
  let best=Infinity, k=-1;
  const v=new THREE.Vector3(),p0=src.attributes.position;
  for(let i=0;i<p0.count;i++) {
    const d=v.fromBufferAttribute(p0,i).distanceToSquared(center);
    if(d<best){best=d;k=i;}
  }
  if(best>225 || k<0) return false;
  if(!originals.has(mesh)) { originals.set(mesh,src);mesh.geometry=src.clone(); }
  const geo=mesh.geometry,{position:p,normal:n,color:c}=geo.attributes;
  center.fromBufferAttribute(p,k);
  const axis=new THREE.Vector3().fromBufferAttribute(n,k).normalize();
  const radius=(shared?7:10)+power*(shared?7:11);
  for(let i=0;i<p.count;i++) {
    v.fromBufferAttribute(p,i);
    const d=v.distanceTo(center)/radius;
    if(d>=1)continue;
    const jitter=Math.sin(v.x*8.29+v.z*4.4+v.y*.7);
    const edge=Math.exp(-(((d-.8)/.12)**2));
    const delta=radius*(.075*edge-(.54+.085*jitter)*(1-d*d)**2);
    v.addScaledVector(axis,delta);
    p.setXYZ(i,v.x,v.y,v.z);
    const f=.2+.8*THREE.MathUtils.smoothstep(d,.38,1);
    c.setXYZ(i,c.getX(i)*f,c.getY(i)*f,c.getZ(i)*f);
  }
  p.needsUpdate=c.needsUpdate=true;geo.computeVertexNormals();geo.computeBoundingSphere();
  const cuts=scars.get(mesh)??[];cuts.push({center,r:radius*.51});scars.set(mesh,cuts);
  return true;
}

export function insideCut(mesh:THREE.Mesh|undefined,local:THREE.Vector3,margin=0) {
  return mesh && scars.get(mesh)?.some(c=>c.center.distanceTo(local)+margin<c.r);
}

export function restoreTerrain() {
  for(const s of surfaces) {
    if(!s.original.size) continue;
    for(const [id,y] of s.original) s.grid.heights[id]=y;
    refresh(s);s.original.clear();groundRevision++;
  }
  for (const [m,original] of originals) {m.geometry.dispose();m.geometry=original;}
  originals.clear();scars.clear();
}
