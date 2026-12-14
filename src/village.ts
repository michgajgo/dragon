import * as T from 'three';

// Coordinates in the home island's wrapping terrain grid, beyond the arch.
export const VX=2466, VZ=-126;
const smooth=T.MathUtils.smoothstep;
export function villageHeight(x:number,z:number) {
  if(Math.abs(x)>250 || Math.abs(z)>210) return -48;
  const a=Math.atan2(z,x), r=Math.hypot(x,z*1.16);
  const coast=190+10*Math.sin(5*a)+6*Math.cos(9*a)+4*Math.sin(13*a);
  const wharf=x< -150 && x>=-228 && Math.abs(z)<=6;
  if(wharf) return 3;
  const hill=19*smooth(x,-150,0)+26*smooth(x,-12,70)+18*smooth(x,95,150);
  const crag=40*smooth(x,100,155)*(.6+.4*Math.cos(z*.13));
  const shelf=3+hill+crag+smooth(Math.abs(z),8,80)*12 + 1.1*Math.sin(z*.11)*Math.cos(x*.09);
  return T.MathUtils.lerp(-40,shelf,smooth(coast-r,-14,14));
}

type Block={x:number;z:number;y:number;w:number;d:number;top:number};
export function buildVillage(parent:T.Group, height:(x:number,z:number)=>number) {
  const group=new T.Group(); group.name='솔바람항'; group.position.set(VX,0,VZ); parent.add(group);
  const blocks:Block[]=[];
  const cube=new T.BoxGeometry(), pointed=new T.ConeGeometry(1,1,8), pole=new T.CylinderGeometry(1,1,1,8);
  const batches=new Map<T.BufferGeometry, {m:T.Matrix4,c:T.Color}[]>();
  const obj=new T.Object3D();
  function piece(x:number,y:number,z:number,w:number,h:number,d:number,color:number,roll=0,geo:T.BufferGeometry=cube,yaw=0) {
    obj.position.set(x,y,z); obj.scale.set(w,h,d); obj.rotation.set(roll,yaw,0,'YXZ'); obj.updateMatrix();
    if(!batches.has(geo)) batches.set(geo,[]);
    batches.get(geo)!.push({m:obj.matrix.clone(),c:new T.Color(color)});
  }
  const beam=0x462b20, trim=0xd5a461, stone=0x625c58, fire=0xffbc57;
  const roofs=[0x99432a,0x366361,0x634435,0x7b2922,0x536336];
  const light=new T.BoxGeometry();
  const ground=(x:number,z:number)=>height(x+VX,z+VZ);
  function house(x:number,z:number,s:number,i:number,hall=false) {
    const y=ground(x,z), wall=[0xa56b42,0x855034,0xc08b53][i%3], roof=roofs[i%5];
    const part=(u:number,v:number,k:number,w:number,h:number,d:number,c:number,angle=0,g:T.BufferGeometry=cube)=>
      piece(x+u*s,y+v*s,z+k*s,w*s,h*s,d*s,c,angle,g);
    blocks.push({x,z,y:y-6*s,w:8*s,d:5.8*s,top:y+13*s});
    part(0,-2.55,0,16.5,7,12,stone);
    part(0,3.35,0,16,5.2,11.4,wall);
    for(let j=0;j<12;j++) part(0,6+j*.55,0,15.9,.58,11.4-j*.92,wall);
    for(const side of [-1,1]) {
      part(0,8.6,side*3.42,19.4,.85,10.65,roof,side*.82);
      for(let j=-4;j<=4;j++) part(j*2.02,8.94,side*3.68,.13,.15,10.4,roof,side*.82);
      part(0,4.95,side*7,19.8,.58,.55,beam);
      for(const u of [-9.4,9.4]) part(u,9.25,side*2.93,.55,.58,12.8,trim,side*.82);
      for(const u of [-7.8,-3,3,7.8]) part(u,3.15,side*5.8,.48,5.4,.52,beam);
      for(const u of [-5.4,0,5.4]) {
        part(u,3.5,side*5.77,1.8,2,.2,beam);
        part(u,3.55,side*5.9,1.35,1.55,.14,fire,0,light);
        part(u,3.55,side*6,.17,1.6,.16,beam);
      }
      part(side*8.04,3,0,.28,5,3.6,beam);
      part(side*8.2,3,0,.22,4.5,2.8,0x723922);
      part(side*8,6,0,.5,.65,11.8,beam);
      part(side*8.1,8,0,.22,1.6,1.6,fire,0,light);
      part(side*8.8,13.35,0,.54,2.5,.55,trim);
      for(let j=0;j<3;j++) part(side*(8.6+j*.65),.83-j*.29,0,1.3,.42,4.5,stone);
    }
    part(0,12.6,0,20,.68,.86,beam);
    part(4,11.6,2,1.75,5,1.55,stone);
    part(4,14.15,2,2.1,.5,1.95,beam);
    if(hall) {
      part(0,13,0,6,6,6,wall); part(0,16,0,6.5,1,6.5,beam);
      part(0,20,0,5.6,8,5.6,roof,0,pointed);
      part(0,24,0,.15,6,.15,trim); part(1.55,26,0,3,1.5,.14,0xb93622);
    }
  }
  house(75,0,2.38,3,true);
  let id=0;
  for(const side of [-1,1]) for(let row=0;row<3;row++) {
    for(let x=-120+row*30;x<120-row*12;x+=43) {
      const z=side*(35+row*34+5*Math.sin(x));
      house(x+side*4,z,.86+.36*(.5+.5*Math.sin(id*65)),id++);
    }
  }
  // Lookouts framing the harbour mouth and a tall beacon on the upper ridge.
  for(const [x,z,h] of [[-149,34,20],[-149,-34,20],[121,59,37],[113,-68,31]]) {
    const y=ground(x,z);
    blocks.push({x,z,y:y-5,w:5,d:5,top:y+h+11});
    piece(x,y+h/2-4,z,5,h+8,5,stone,0,pole);
    piece(x,y+h,z,7,2,7,beam,0,pole);
    piece(x,y+h+3,z,4,5,4,fire,0,pointed);
    for(const a of [-4,4]) for(const b of [-4,4]) piece(x+a,y+h+3,z+b,.8,6,.8,beam);
    piece(x,y+h+10,z,9,10,9,0x395556,0,pointed);
    piece(x,y+h+16,z,.25,7,.25,beam);piece(x+3,y+h+18,z,6,2.6,.16,0xbe452b);
  }
  for(let x=-228;x<=-150;x+=1.5) piece(x,3.12,0,1.43,.42,13,x%3===0?0x805136:0xa07049);
  for(const s of [-1,1]) {
    for(let x=-228;x<-151;x+=9) piece(x,1,s*6,.55,7,.55,beam,0,pole);
    for(let x=-225;x<-152;x+=18) {
      piece(x,4.4,s*6,.37,2.9,.37,beam);
      piece(x,5.86,s*6,.52,.45,.52,fire,0,light);
    }
    // Curved clinker hulls with raised stems, benches and striped square sails.
    for(const [x,d] of [[-211,15],[-205,44]]) {
      for(let j=-10;j<=10;j++) {
        const f=j*j/100;
        piece(x+j*1.6,1+f*f*3,s*d,1.75,2.4,7*(1-f)+1,beam);
        piece(x+j*1.6,2.2+f*f*3,s*d,1.65,.35,7*(1-f)+1,trim);
      }
      piece(x,13,s*d,.32,25,.32,beam,0,pole);
      for(let j=-4;j<=4;j++) piece(x-1.8+j*j*.09,15,s*d+j*1.75,.45,14,1.79,j%2?0xe0cda2:0xa33725);
      piece(x,22.3,s*d,.65,.6,18,beam);
    }
  }
  // Small groves leave the centre open as a landing green.
  for(let i=0;i<108;i++) {
    const a=i*2.4, r=132+36*Math.sin(i*7.34), x=Math.cos(a)*r,z=Math.sin(a)*r*.86;
    if(Math.abs(z)<22 || blocks.some(b=>Math.abs(x-b.x)<b.w+5&&Math.abs(z-b.z)<b.d+5)) continue;
    const y=ground(x,z), h=10+6*Math.cos(i*4);
    piece(x,y+2,z,.45,6,.45,beam,0,pole);
    for(let j=0;j<3;j++) piece(x,y+h*(.47+j*.215),z,h*(.28-.055*j),h*.66,h*(.28-.055*j),j===0?0x183e35:0x305841,0,pointed);
  }
  for(const [geo,items] of batches) {
    const mat=geo===light?new T.MeshBasicMaterial({color:new T.Color(2.6,2,1.5)}):new T.MeshStandardMaterial({roughness:.87});
    const mesh=new T.InstancedMesh(geo,mat,items.length);
    items.forEach(({m,c},i)=>{mesh.setMatrixAt(i,m);mesh.setColorAt(i,c)});
    mesh.layers.enable(2); mesh.castShadow=mesh.receiveShadow=true; group.add(mesh);
  }
  return {foundation(lx:number,lz:number){
    const x=lx-VX,z=lz-VZ;
    return Math.abs(x)<240 && Math.abs(z)<170 && ((x< -145 && Math.abs(z)<12) ||
      blocks.some(b=>Math.abs(x-b.x)<b.w+6 && Math.abs(z-b.z)<b.d+6));
  },contact(lx:number,y:number,lz:number,r:number,n?:T.Vector3){
    const x=lx-VX,z=lz-VZ;
    if(Math.abs(x)>210+r||Math.abs(z)>175+r) return 0;
    let best=0;
    for(const b of blocks) {
      const dx=r+b.w-Math.abs(x-b.x), dz=r+b.d-Math.abs(z-b.z), dy=b.top+r-y;
      const pen=Math.min(dx,dy,dz);
      if(pen<=best || y+r<b.y) continue;
      best=pen;
      n?.set(dx===pen?Math.sign(x-b.x)||1:0,dy===pen?1:0,dz===pen?Math.sign(z-b.z)||1:0).normalize();
    }
    return best;
  }};
}
