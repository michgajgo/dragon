import * as THREE from 'three';
import { groundRevision, scorched } from './erosion';
import { fallbackSteps } from './shaderFallback';
import { groundContact, type Island } from './island';
import { mulberry } from './noise';

// Every tussock has a permanent seed. Two concentric fields of actual geometry share the
// same wind and light; nothing rotates towards the lens as the camera turns.
function tuft(far: boolean) {
  const rnd = mulberry(far ? 113 : 205);
  const pos: number[] = [], uv: number[] = [], normals: number[] = [], index: number[] = [];
  for (let blade = 0; blade < (far ? 7 : 8); blade++) {
    const seed = !far && blade === 7;
    const az = blade * 2.4 + rnd() * .6;
    const twist = (rnd() - .5) * 2.8;
    const root = (far ? .38 : .082) * Math.sqrt(rnd());
    const height = seed ? 1.3 : .46 + .57 * rnd();
    const width = seed ? .003 : far ? .025 + .017 * rnd() : .0055 + .008 * rnd();
    const lean = seed ? .095 : .09 + rnd() * .39;
    const cx = Math.cos(az), cz = Math.sin(az);
    const seg = far ? 1 : seed ? 4 : 3;
    for (let i = 0; i <= seg; i++) {
      const v = seed ? [0, .42, .78, .89, 1][i] : i / seg;
      const w = seed && i === 3 ? .011 : width * (1 - v * .68) * (i===0 && !far ? .59 : 1);
      const arch = root + lean * Math.pow(v, 1.85);
      const q = pos.length / 3;
      for (const s of i === seg ? [0] : [-1, 1]) {
        const tx = Math.sin(az + twist * v), tz = -Math.cos(az + twist * v);
        pos.push(cx * arch + tx * s * w, v * height * (1 - v*v * lean * .35), cz * arch + tz * s * w);
        normals.push(-cx * (.19 + v * .46) + tx * s * .38, 1, -cz * (.19 + v * .46) + tz * s * .38);
        uv.push((s + 1) * .5 + (seed ? 2 : 0), v);
      }
      if (i > 0) {
        index.push(q-2, q-1, q);
        if (i !== seg) index.push(q-1, q+1, q);
      }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(index);
  g.normalizeNormals();
  return g;
}

function leafMaterial(sun: THREE.Vector3, far: boolean) {
  const U = {
    uTime: { value: 0 }, uSunDir: { value: sun }, uRing: { value: new THREE.Vector4() },
    ...groundContact,
    uFar: { value: far ? 1 : 0 },
  };
  const mat = new THREE.MeshLambertMaterial({ name:'grass', side:THREE.DoubleSide });
  mat.onBeforeCompile = sh => {
    Object.assign(sh.uniforms, U);
    sh.vertexShader = sh.vertexShader.replace('#include <common>', `#include <common>
      uniform vec3 uSunDir, uFoot;
      uniform vec4 uRing, uBody;
      uniform float uTime, uFar;
      varying vec4 vBlade;`)
      .replace('#include <project_vertex>', /* glsl */ `
        vec3 root = instanceMatrix[3].xyz;
        float h = instanceMatrix[1].y;
        float v = uv.y;
        float ear = step(1.5, uv.x);
        float r = length(root.xz - uRing.xy);
        float dist = length(root - cameraPosition);
        float scale = (1. - smoothstep(uRing.z, uRing.w, r)) * smoothstep(.48,1.65,dist);
        scale *= mix(1.-smoothstep(20.,31.,dist), smoothstep(6.,13.,r)*(1.-smoothstep(42.,63.,dist)), uFar);
        float variant = fract(root.x*.87 + root.z*.579 + h*3.);
        scale *= 1. - ear * step(.21, variant);
        vec3 p = root + mat3(instanceMatrix) * position * scale;
        float gust = .5 + .5*sin(uTime*1.1 - dot(root.xz,vec2(.41,.27)));
        float ripple = sin(uTime*3.2 - root.z*1.53 + root.x*.73 + gust);
        float flutter = sin(uTime*6.7 + variant*14. + position.x*4.);
        float swell = sin(uTime*.64-dot(root.xz,vec2(.098,.074)));
        float sway = (.13 + .19*gust + .075*swell + .09*ripple + .045*flutter)*v*v*h*scale;
        p.xz += sway*vec2(.74,.67);
        p.y -= sway*(.12+.19*gust);
        vec2 foot = p.xz - uFoot.xz;
        float dp = length(foot);
        float push = (1.-smoothstep(.16,.78,dp)) * (1.-smoothstep(.55,1.9,abs(uFoot.y-root.y))) * v;
        p.xz += foot * (.31 * push / max(dp,.001));
        p.y -= push*h*.52;
        vec2 toBody = p.xz - uBody.xy;
        float under = length(vec2(dot(toBody, uBody.zw)*.32, dot(toBody,vec2(uBody.w,-uBody.z))*.77));
        p.y -= (1.-smoothstep(.35,1.37,under)) * v*h*.72;
        float back = max(0., dot(normalize(p-cameraPosition),uSunDir));
        vBlade = vec4(uv.x-ear*2.,v,back*back*back*(.8+.2*gust),ear);
        vec4 mvPosition = viewMatrix * vec4(p,1.);
        gl_Position = projectionMatrix * mvPosition;`);
    sh.fragmentShader = sh.fragmentShader.replace('#include <common>', `#include <common>
      varying vec4 vBlade;
      uniform float uFar;`)
      .replace('#include <color_fragment>', /* glsl */ `#include <color_fragment>
        float v = vBlade.y;
        float edge = abs(vBlade.x*2.-1.);
        float vein = 1.-smoothstep(.02,.21,edge);
        float tip = smoothstep(.42,1.,v);
        // Occlusion at the roots, a fine midrib, and wheat-coloured seed heads above the canopy.
        diffuseColor.rgb *= (.49+.68*smoothstep(-.05,.87,v)) * (1.+.16*vein+.13*edge);
        diffuseColor.rgb *= mix(vec3(1.),vec3(1.46,1.21,.91),tip);
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(.54,.37,.15), vBlade.w*smoothstep(.68,.87,v));`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        normal *= faceDirection;`)
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
        totalEmissiveRadiance += diffuseColor.rgb * (vec3(.105,.13,.07)+uFar*.16+vec3(1.15,.8,.31)*vBlade.z*(.22+tip));`);
  };
  fallbackSteps(mat, 1, (m,step) => { if (step) m.onBeforeCompile = () => {}; });
  return { mat, U };
}

const fresh = new THREE.Color(.088,.226,.037);
const straw = new THREE.Color(.39,.345,.093);

// Cache cells around the rider; pack just those in front of the camera into one draw per ring.
// On an edit, or when we enter a new cell, only the newly visible/changed tiles need scattering.
function field(island: Island, sun: THREE.Vector3, far: boolean) {
  const size = far ? 6.8 : 2.6, side = far ? 14 : 12, count = far ? 122 : 74;
  const radius = (side / 2 - 1) * size;
  const extra = far ? 0 : 272;
  const { mat, U } = leafMaterial(sun, far);
  const mesh = new THREE.InstancedMesh(tuft(far), mat, side*side*count + extra*36);
  mesh.name = far ? 'hillside-grass' : 'meadow-blades';
  mesh.frustumCulled = false;
  mesh.receiveShadow = !far;
  mesh.setColorAt(0, fresh);
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  mesh.instanceColor!.setUsage(THREE.DynamicDrawUsage);
  mesh.count = 0;
  const slots = Array.from({length:side*side}, () => ({x: Infinity, z: Infinity, rev: -1, n: 0, visible: false,
    data: new Float32Array(count * 19)}));
  const color = new THREE.Color(), matrix = new THREE.Matrix4();
  const bounds = new THREE.Sphere();

  function scatter(slot: typeof slots[number], i: number, j: number, close: boolean) {
    slot.x = i; slot.z = j; slot.n = 0; slot.rev = groundRevision;
    const num = count + (close ? extra : 0);
    const rnd = mulberry((Math.imul(i,73856093) ^ Math.imul(j,19349663)) + (far ? 19 : 73));
    if (slot.data.length < num*19) slot.data = new Float32Array(num*19);
    const {spot, facing} = island;
    for (let k = 0; k < num; k++) {
      const x = (i+rnd())*size, z = (j+rnd())*size;
      const rot = rnd()*Math.PI*2, length = rnd(), tone = rnd(), width = rnd();
      const y = island.heightAt(x,z);
      if (y < 5 || scorched(x,z)) continue;
      const gx = (island.heightAt(x+.78,z)-y)/.78, gz = (island.heightAt(x,z+.78)-y)/.78;
      const slope = gx*gx+gz*gz;
      if (slope > .78) continue;
      const patch = Math.sin(x*.74 + z*.4 + Math.sin(z*.87))*.24 + Math.sin(z*.39-x*.45)*.21 + .51;
      const growth = 1 - THREE.MathUtils.smoothstep(slope,.085,.78);
      let h = (.21+.45*length+.28*patch)*growth*(far ? .75 : 1);
      if (h < .046) continue;
      // Short, soft turf between the seated figures and the lens; taller tufts frame either side.
      const f = (x-spot.x)*facing.x+(z-spot.z)*facing.z;
      if (f > -6 && f < .7) {
        const across = Math.abs((x-spot.x)*facing.z-(z-spot.z)*facing.x);
        const centre = .48 - .16 * THREE.MathUtils.smoothstep(-f, .1, 1.25);
        h *= centre+(1-centre)*THREE.MathUtils.smoothstep(across,.56,1.85);
      }
      const w = (.51 + width*.49) * (far ? 1 : Math.min(1, .44 + h));
      const cs = Math.cos(rot)*w, sn = Math.sin(rot)*w;
      // Shear the roots along the hillside so the uphill half of a clump isn't buried.
      matrix.set(cs,0,sn,x, gx*cs-gz*sn,h,gx*sn+gz*cs,y-.022, -sn,0,cs,z, 0,0,0,1);
      color.copy(fresh).lerp(straw, .07+.53*tone*tone+.32*(1-patch)).multiplyScalar(.8+length*.38);
      matrix.toArray(slot.data,slot.n*16);
      color.toArray(slot.data,slot.data.length/19*16+slot.n*3);
      slot.n++;
    }
  }

  function update(t: number, focus: THREE.Vector3, height: number, view: THREE.Frustum) {
    if (height > (far ? 65 : 32)) { mesh.visible = false; return; }
    U.uTime.value = t;
    U.uRing.value.set(focus.x, focus.z, radius*.69, radius);
    const x0 = Math.floor(focus.x/size) - side/2, z0 = Math.floor(focus.z/size) - side/2;
    let dirty = false;
    for (let i = x0; i < x0+side; i++) for (let j = z0; j < z0+side; j++) {
      const slot = slots[((i%side+side)%side)*side + (j%side+side)%side];
      const x = (i+.5)*size, z = (j+.5)*size;
      const r2 = (x-focus.x)**2 + (z-focus.z)**2;
      const y = island.heightAt(x,z);
      bounds.center.set(x,y+.35,z);
      bounds.radius = size*1.07+1;
      const visible = y > -5 && r2 < (radius+size*.73)**2 && (!far || r2 > 4) && view.intersectsSphere(bounds);
      if (slot.visible !== visible) { slot.visible = visible; dirty = true; }
      if (!visible) continue;
      if (slot.x !== i || slot.z !== j || slot.rev !== groundRevision) {
        const close = !far && (x-island.spot.x)**2+(z-island.spot.z)**2 < 32;
        scatter(slot,i,j,close);
        dirty = true;
      }
    }
    if (dirty) {
      let n = 0;
      for (const slot of slots) {
        if (!slot.visible || !slot.n) continue;
        const offset = slot.data.length/19*16;
        mesh.instanceMatrix.array.set(slot.data.subarray(0,slot.n*16),n*16);
        mesh.instanceColor!.array.set(slot.data.subarray(offset,offset+slot.n*3),n*3);
        n += slot.n;
      }
      mesh.count = n;
      if (n) for (const buffer of [mesh.instanceMatrix, mesh.instanceColor!]) {
        buffer.clearUpdateRanges();
        buffer.addUpdateRange(0,n*buffer.itemSize);
        buffer.needsUpdate = true;
      }
    }
    mesh.visible = mesh.count > 0;
  }
  return { mesh, update };
}

export function createGrass(scene: THREE.Scene, island: Island, sun: THREE.Vector3) {
  const near = field(island, sun, false), far = field(island, sun, true);
  scene.add(near.mesh,far.mesh);
  return {
    update(t: number, focus: THREE.Vector3, camera: THREE.Camera, view: THREE.Frustum,
           walker: THREE.Vector3 | null, body: THREE.Object3D | null) {
      const { uFoot, uBody } = groundContact;
      if (walker) uFoot.value.copy(walker); else uFoot.value.y = -1e4;
      if (body) uBody.value.set(body.position.x,body.position.z,Math.sin(body.rotation.y),Math.cos(body.rotation.y));
      else uBody.value.set(1e6,1e6,1,0);
      const height = camera.position.y - Math.max(0,island.heightAt(camera.position.x,camera.position.z));
      near.update(t, focus, height, view);
      far.update(t, focus, height, view);
    },
  };
}
