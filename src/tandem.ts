import * as THREE from 'three';
import type { Figure, FigurePose } from './hiccup';

// The pad and passenger ride in the moving saddle's frame, not the world or
// the pilot's hips. That keeps them seated while the pilot climbs down.
export function rearSeat(frame:THREE.Group, rider:Figure) {
  const pad = new THREE.Mesh(new THREE.SphereGeometry(1,28,12),
    new THREE.MeshStandardMaterial({color:0x46291d,roughness:.73}));
  pad.position.set(0,.068,-.342);
  pad.rotation.x=.18;
  pad.scale.set(.255,.056,.325);
  pad.castShadow=pad.receiveShadow=true;
  const seam = new THREE.Mesh(new THREE.TorusGeometry(.952,.024,6,42),
    new THREE.MeshStandardMaterial({color:0x9a5e33,roughness:.67}));
  seam.rotation.x=Math.PI/2;
  seam.position.y=.28;
  pad.add(seam);
  frame.add(pad);
  pad.visible=false;

  const pair=():[THREE.Vector3,THREE.Vector3]=>[new THREE.Vector3(),new THREE.Vector3()];
  const hands=pair(), knees=pair(), feet=pair();
  const sole = new THREE.Quaternion();
  const pose:FigurePose={t:0,speed:0,run:0,air:0,crouch:0,sit:1,lean:0,look:0,wind:0,tuck:0,bob:0};
  function set(active:boolean) {
    pad.visible=active;
    if(!active) return;
    frame.add(rider.root);
    rider.root.visible=true;
    rider.root.traverse(o=>o.layers.enable(2));
    pose.tuck=pose.lean=0;
  }
  function update(dt:number,pilot:Figure,front:FigurePose,hold:number,look:number) {
    if(!pad.visible) return;
    const t=front.t;
    pose.t=t+.61;
    pose.wind=THREE.MathUtils.lerp(4,front.wind,hold);
    pose.bob=(front.bob??0)*.85;
    pose.embrace=hold;
    pose.lean+=(front.lean*hold-pose.lean)*(1-Math.exp(-dt*8));
    pose.tuck!+=((front.tuck??0)*hold-pose.tuck!)*(1-Math.exp(-dt*9));
    pose.look=hold*(-.21+.046*Math.sin(t*.94))+(1-hold)*look;
    // Rotate from the hips so that a dive doesn't slide either rider off the seat.
    rider.root.rotation.set(.013*pose.bob,0,.024*hold);
    if (hold && pilot.root.parent===frame) rider.root.quaternion.premultiply(pilot.root.quaternion);
    rider.root.position.set(0,-rider.seat,0).applyQuaternion(rider.root.quaternion);
    rider.root.position.y+=.092+.012*pose.bob-.015*pose.tuck!;
    rider.root.position.z-=.324;
    rider.update(dt,pose);

    frame.updateWorldMatrix(true,false);
    frame.getWorldQuaternion(sole);
    for(let k=0;k<2;k++) {
      const sign=k===0?1:-1;
      knees[k].set(sign*.382,.04,-.008).applyMatrix4(frame.matrixWorld);
      feet[k].set(sign*.39,-.37,-.145).applyMatrix4(frame.matrixWorld);
      hands[k].set(sign*.25,.177,-.114).applyMatrix4(frame.matrixWorld);
    }
    rider.plant(feet,1,sole,knees);
    if (hold<1) rider.reach(hands,1-hold);
    rider.embrace(pilot.waist,hold);
  }
  return {set,update,get active(){return pad.visible;}};
}
