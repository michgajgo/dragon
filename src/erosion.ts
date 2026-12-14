import * as THREE from 'three';
import {gridHeight, type HeightGrid} from './islandBuild';

// Impact edits live in the island's local space. Only touched samples need an undo record;
// both mesh resolutions and walking/landing all read the same edited elevation grid.
type GroundMesh={mesh:THREE.Mesh; step:number; normals:Map<number,THREE.Vector3>};
type Surface={grid:HeightGrid; group:THREE.Group; meshes:GroundMesh[]; original:Map<number,number>; marks:CliffMarks};
// A steep triangle can span the entire cliff. Draw marks in three dimensions
// instead of stretching the burnt vertex colours all the way to the sea.
export const MARKS = 8;
export function cliffMarks() {
  return {uCuts:{value:Array.from({length:MARKS},()=>new THREE.Vector4(0,0,0,0))},uCutCount:{value:0}};
}
type CliffMarks=ReturnType<typeof cliffMarks>;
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

export function registerGround(group:THREE.Group, grid:HeightGrid, marks:CliffMarks, ...meshes:THREE.Mesh[]) {
  for (const m of meshes) {
    const geometry=m.geometry;
    geometry.setAttribute('burn',new THREE.BufferAttribute(new Uint8Array(geometry.attributes.position.count),1,true));
  }
  surfaces.push({group,grid,marks,meshes:meshes.map((mesh,i)=>({mesh,step:i===0?1:3,normals:new Map()})),original:new Map()});
}

function refresh(s:Surface,x=0,z=0,r=Infinity) {
  const {cell,nx,nz,heights,x0,z0}=s.grid;
  const norm=new THREE.Vector3();
  const delta=(i:number)=>heights[i]-(s.original.get(i)??heights[i]);
  for(const {mesh,step,normals} of s.meshes) {
    const g=mesh.geometry;
    const {position:p,normal:n,burn}=g.attributes;
    let lo=p.count,hi=-1;
    const reach=r+cell*(step+1);
    const fullGrid=p.count===nx*nz;
    const from=fullGrid?Math.max(0,Math.floor((z-reach-z0)/cell)*nx):0;
    const to=fullGrid?Math.min(p.count,Math.ceil((z+reach-z0)/cell+1)*nx):p.count;
    for(let i=from;i<to;i++) {
      const px=p.getX(i),pz=p.getZ(i);
      if(Math.abs(px-x)>reach || Math.abs(pz-z)>reach) continue;
      const ix=Math.round((px-x0)/cell), iz=Math.round((pz-z0)/cell), id=ix+iz*nx;
      const base=normals.get(i);
      if(!isFinite(r)) {
        if(!base) continue;
        n.setXYZ(i,base.x,base.y,base.z);
        burn.setX(i,0);
      } else {
        if(ix<step||ix>=nx-step||iz<step||iz>=nz-step) continue;
        const l=id-step, rt=id+step, up=id-step*nx, down=id+step*nx;
        if(!s.original.has(id)&&!s.original.has(l)&&!s.original.has(rt)&&!s.original.has(up)&&!s.original.has(down)) continue;
        // Add only the change of slope. Replacing every normal inside a square
        // with a different estimator left a visible border after the hit.
        const b=base??new THREE.Vector3().fromBufferAttribute(n,i);
        if(!base) normals.set(i,b);
        const span=step*cell;
        const height=s.original.get(id)??heights[id];
        const slope=(j:number)=>delta(j)*(1-THREE.MathUtils.smoothstep(Math.abs((s.original.get(j)??heights[j])-height),span,2*span));
        const scale=b.y/(2*span);
        norm.set(b.x+(slope(l)-slope(rt))*scale,b.y,b.z+(slope(up)-slope(down))*scale).normalize();
        n.setXYZ(i,norm.x,norm.y,norm.z);
        burn.setX(i,Math.min(1,Math.abs(delta(id))*.21));
      }
      p.setY(i,heights[id]);
      lo=Math.min(lo,i); hi=Math.max(hi,i);
    }
    if(!isFinite(r)) normals.clear();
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
    if(Math.hypot(gridHeight(s.grid,x+cell,z)-gridHeight(s.grid,x-cell,z),gridHeight(s.grid,x,z+cell)-gridHeight(s.grid,x,z-cell))>cell*2) {
      const {uCuts,uCutCount}=s.marks;
      uCuts.value.unshift(uCuts.value.pop()!.set(x,at.y,z,1/(r*.67)));
      uCutCount.value=Math.min(MARKS,uCutCount.value+1);
    }
    const cx=(x-x0)/cell,cz=(z-z0)/cell;
    for(let j=Math.max(1,Math.floor(cz-r/cell));j<=Math.min(nz-2,cz+r/cell);j++) {
      for(let i=Math.max(1,Math.floor(cx-r/cell));i<=Math.min(nx-2,cx+r/cell);i++) {
        const id=i+j*nx, y=heights[id];
        const d=Math.hypot((i-cx)*cell,(j-cz)*cell,y-at.y)/r;
        if(d>=1 || y<-12) continue;
        if(s.group.userData.protectedGround?.(x0+i*cell,z0+j*cell)) continue;
        if(!s.original.has(id)) s.original.set(id,y);
        const ragged=.88+.18*Math.sin(i*21.37+j*9.18);
        const depth=(1-d*d)**2*(r*.48+Math.max(0,y-at.y)*.34);
        const rim=Math.exp(-(((d-.79)/.11)**2))*r*.075;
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
  const previous=n.array.slice(), blend=new Float32Array(p.count);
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
    blend[i]=1-THREE.MathUtils.smoothstep(d,.46,1);
    const f=1-.42*blend[i];
    c.setXYZ(i,c.getX(i)*f,c.getY(i)*f,c.getZ(i)*f);
  }
  p.needsUpdate=c.needsUpdate=true;geo.computeVertexNormals();geo.computeBoundingSphere();
  for(let i=0;i<n.count;i++) {
    const j=i*3;
    if(!blend[i]) n.setXYZ(i,previous[j],previous[j+1],previous[j+2]);
    else {
      v.fromBufferAttribute(n,i).lerp(axis.fromArray(previous,j),1-blend[i]).normalize();
      n.setXYZ(i,v.x,v.y,v.z);
    }
  }
  n.needsUpdate=true;
  const cuts=scars.get(mesh)??[];cuts.push({center,r:radius*.51});scars.set(mesh,cuts);
  return true;
}

export function insideCut(mesh:THREE.Mesh|undefined,local:THREE.Vector3,margin=0) {
  return mesh && scars.get(mesh)?.some(c=>c.center.distanceTo(local)+margin<c.r);
}

export function restoreTerrain() {
  for(const s of surfaces) {
    s.marks.uCutCount.value=0;
    if(!s.original.size) continue;
    for(const [id,y] of s.original) s.grid.heights[id]=y;
    refresh(s);s.original.clear();groundRevision++;
  }
  for (const [m,original] of originals) {m.geometry.dispose();m.geometry=original;}
  originals.clear();scars.clear();
}
