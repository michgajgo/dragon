import * as THREE from "three";
import {buildVillage, villageHeight, VX, VZ} from './village';
import {insideCut, registerGround, cliffMarks, MARKS} from './erosion';
import {fallbackSteps} from './shaderFallback';
import { asset } from "./asset";
import { seaReflections, waterNormals } from './ocean';
import { fbm, noise3, smoothstepJS } from "./noise";
import { surfaceNets, type MeshData } from "./mesher";
import { angDiff, archSDF, bladeSDF, columnSDF, makeCoast, terrace, type SDF } from "./terrain";

// A Faroe-style island: sheer basalt sea cliffs with grass rolling over the lip, terraced mountains
// inland, a cove with a waterfall dropping straight into the sea, and giant stacks offshore: a jagged
// blade, a sea arch you can fly through, and tall columns. The whole group repeats every ISLAND_FIELD
// metres so there is always land somewhere ahead; far away it sinks below the horizon before it moves.

export const ISLAND_FIELD = 14000;
export const ISLAND_SINK = { start: 3100, k: 5.1e-5 };

const RX = 1250;
const RZ = 820;
const EXT_X = 1650;
const EXT_Z = 1200;
const GX = 740;
const GZ = 400;
const SPOT_TH = -0.2; // where the walker stands, on a headland
const COVE_TH = -0.5; // the cove with the waterfall, to the walker's left

export type RockTextures = { tAlb: THREE.IUniform; tNor: THREE.IUniform; tArm: THREE.IUniform };

export type Island = {
  group: THREE.Group;
  /** Ground height in world coordinates, -60 out at sea. */
  heightAt(x: number, z: number): number;
  /** How deep a sphere at p with radius r is in the island or a landmark; the push-out direction goes to `n`. */
  collide(p: THREE.Vector3, r: number, n: THREE.Vector3): number;
  /** p is inside rock or ground */
  solid(p: THREE.Vector3): boolean;
  /** a stack of the regular rock field would stand on land or inside a landmark here */
  excludes(x: number, z: number, r: number): boolean;
  spot: THREE.Vector3;
  facing: THREE.Vector3;
  /** a new flight heads from the world origin toward the arch */
  startHeading: number;
  update(t: number, focus: THREE.Vector3, view: THREE.Frustum): void;
  /** the island jumped to its next copy; anything placed relative to it must be checked again */
  moved: boolean;
  /** How far p is from the nearest waterfall; the closest point of its falling water goes to `out`. */
  nearestFall(p: THREE.Vector3, out: THREE.Vector3): number;
};

// ---------- coastline: radius around the island centre as a function of angle ----------
const coast = makeCoast(RX, RZ, 101, { notches: [[COVE_TH, 0.3, 0.1]], capes: [[SPOT_TH, 0.05, 0.06]] });
const coastDist = coast.dist;

// the stream that feeds the waterfall: from the cove's far wall straight inland
let fallTop = new THREE.Vector3();
let fallOut = new THREE.Vector2(1, 0);

function rawHeight(x: number, z: number) {
  if(x>1650) return villageHeight(x-VX,z-VZ);
  const { d, inland } = coastDist(x, z);
  // cliff height changes along the coast: low over the coves, towering on the headlands
  const hN = Math.min(1, Math.max(0, 0.5 + 0.75 * fbm(x / 700, z / 700, 3.3, 103, 3)));
  const top = 38 + 200 * Math.pow(hN, 1.35);
  if (d < 0) {
    let h = Math.max(-48, -5 + d * 0.4);
    // boulders and reefs at the foot of the cliffs
    const b = fbm(x / 11, z / 11, 0.7, 105, 2);
    h = Math.max(h, (-3 + Math.max(0, b + 0.15) * 9) * smoothstepJS(-38, -3, d) - (1 - smoothstepJS(-38, -3, d)) * 40);
    return h;
  }
  const W = 8 + 12 * (0.5 + 0.5 * noise3(x / 110, 0, z / 110, 106));
  // the wall rises straight out of the sea and rounds over at the lip; lava beds step it back in ledges
  const s = Math.min(1, d / W);
  const f = Math.sqrt(s) * (1 - 0.15 * (1 - s));
  const raw = -5 + (top + 5) * f;
  const bedH = 16 + 8 * noise3(x / 300, 1, z / 300, 110);
  let h = raw < top - 4 ? terrace(raw, bedH) * 0.55 + raw * 0.45 : raw;
  // grass rolls over the lip and rises in humps
  h += Math.max(0, d - W) * 0.05 + 22 * (0.5 + 0.5 * fbm(x / 160, z / 160, 1.1, 107, 3)) * smoothstepJS(W, W + 90, d);
  // terraced basalt mountains well inland
  const m = Math.max(0, fbm(x / 1050, z / 1050, 7.7, 104, 4) + 0.22) * 760 * smoothstepJS(0.12, 0.55, inland);
  h += terrace(m, 34) * 0.75 + m * 0.25;
  // the stream valley
  const vx = x - fallTop.x, vz = z - fallTop.z;
  const along = -(vx * fallOut.x + vz * fallOut.y);
  const perp = vx * -fallOut.y + vz * fallOut.x;
  const valley = Math.exp(-((perp / (38 + along * 0.08)) ** 2)) * smoothstepJS(-30, 10, along) * (1 - smoothstepJS(450, 900, along));
  h -= valley * (28 + along * 0.06) * smoothstepJS(0, W + 6, d);
  return h;
}

// ---------- landmarks: signed distance fields meshed with surface nets ----------
type Landmark = { cx: number; cz: number; yaw: number; sdf: SDF; radius: number; top: number; mesh?: THREE.Mesh };

/** A rock mesh from the mesher, with the attributes the rock material reads. */
export function rockGeometry(data: MeshData, seed: number) {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(data.position, 3));
  geo.setAttribute("normal", new THREE.BufferAttribute(data.normal, 3));
  geo.setIndex(new THREE.BufferAttribute(data.index, 1));
  const P = geo.attributes.position;
  const N = geo.attributes.normal;
  const n = P.count;
  const aH = new Float32Array(n);
  const col = new Float32Array(n * 3);
  const base = new THREE.Color().setHSL(0.075, 0.07, 0.3);
  const c = new THREE.Color();
  for (let i = 0; i < n; i++) {
    const y = P.getY(i);
    // aH drives the material: pale ledges below, grass on the up-facing parts high up
    aH[i] = 0.5 + 0.5 * smoothstepJS(28, 75, y + noise3(P.getX(i) / 30, 0, P.getZ(i) / 30, seed) * 20);
    c.copy(base).offsetHSL(0, 0, noise3(P.getX(i) / 14, y / 10, P.getZ(i) / 14, seed + 2) * 0.06 + N.getY(i) * 0.03);
    col.set([c.r, c.g, c.b], i * 3);
  }
  geo.setAttribute("aH", new THREE.BufferAttribute(aH, 1));
  geo.setAttribute("color", new THREE.BufferAttribute(col, 3));
  geo.computeBoundingSphere();
  return geo;
}

function meshLandmark(lm: Landmark, rockMat: THREE.Material, cell: number, bounds: [number, number, number][], seed: number) {
  const geo = rockGeometry(surfaceNets(lm.sdf, bounds[0], bounds[1], cell), seed);
  const mesh = new THREE.Mesh(geo, rockMat);
  mesh.position.set(lm.cx, 0, lm.cz);
  mesh.rotation.y = lm.yaw;
  mesh.receiveShadow = true;
  lm.mesh = mesh;
  return mesh;
}

// ---------- terrain material: basalt cliffs, grass on the slopes, wet rock and foam at the waterline ----------
// The same footprints that bend the blades also darken the ground below them.
export const groundContact = {
  uFoot: { value: new THREE.Vector3(0, -1e4, 0) },
  uBody: { value: new THREE.Vector4(1e6, 1e6, 1, 0) },
};
let groundTex: { tGrass: THREE.IUniform; tGrassN: THREE.IUniform; tFoam: THREE.IUniform } | null = null;
/** `moss` (0..1): how far turf and moss climb the steep faces; the wet green islands get more. */
export function terrainMaterial(rockTex: RockTextures, sink: string, time: { value: number }, moss = 0.15, appear: THREE.IUniform = { value: 1 }) {
  if (!groundTex) {
    const tl = new THREE.TextureLoader();
    const tex = (url: string, srgb: boolean) => {
      const t = tl.load(url);
      t.wrapS = t.wrapT = THREE.RepeatWrapping;
      t.anisotropy = 8;
      t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
      return t;
    };
    groundTex = {
      tGrass: { value: tex(asset("/textures/grass/grass_diff.jpg"), true) },
      tGrassN: { value: tex(asset("/textures/grass/grass_nor_gl.jpg"), false) },
      tFoam: { value: waterNormals() },
    };
  }
  const marks=cliffMarks();
  const uniforms = { ...rockTex, ...groundTex, ...groundContact, ...marks, uTime: time, uMoss: { value: moss }, uAppear: appear };
  const mat = new THREE.MeshStandardMaterial({ name: "terrain", roughness: 1, metalness: 0 });
  mat.userData.marks=marks;
  mat.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, uniforms);
    sh.vertexShader = sh.vertexShader
      .replace("#include <common>", `#include <common>\nattribute float burn; varying float vBurn; varying vec3 vTP;\nvarying vec3 vTN;`)
      .replace(
        "#include <project_vertex>",
        /* glsl */ `
        vec4 rw = modelMatrix * vec4(transformed, 1.0);
        vTP = transformed;
        vBurn = burn;
        vTN = normalize(objectNormal);
        ${sink}
        vec4 mvPosition = viewMatrix * rw;
        gl_Position = projectionMatrix * mvPosition;`,
      );
    sh.fragmentShader = sh.fragmentShader
      .replace(
        "#include <common>",
        /* glsl */ `#include <common>
        uniform sampler2D tAlb; uniform sampler2D tNor; uniform sampler2D tArm;
        uniform sampler2D tGrass; uniform sampler2D tGrassN; uniform sampler2D tFoam;
        uniform float uTime; uniform float uMoss; uniform float uAppear;
        varying float vBurn; varying vec3 vTP; varying vec3 vTN;
        uniform vec4 uCuts[${MARKS}]; uniform int uCutCount;
        uniform vec3 uFoot; uniform vec4 uBody;`,
      )
      .replace(
        "#include <color_fragment>",
        /* glsl */ `
        #if FALLBACK_STEP == 1
        float grassAmt = smoothstep(.62,.91,vTN.y) * smoothstep(1.,7.,vTP.y) * (1.-vBurn);
        vec3 arm = vec3(1.,.85,0.);
        float wet = 0.;
        float rockAO = 1.;
        vec3 stone = texture2D(tAlb,(vTP.xz+vTP.y*.6)*.042).rgb;
        vec3 turf = texture2D(tGrass,vTP.xz*.046).rgb;
        diffuseColor.rgb = mix(stone,turf*vec3(.6,.86,.38),grassAmt)*(1.-vBurn*.48*smoothstep(.26,.7,vTN.y));
        #else
        vec3 tN = normalize(vTN);
        vec3 bw = pow(abs(tN), vec3(4.0));
        bw /= bw.x + bw.y + bw.z;
        vec3 sgn = sign(tN + 1e-4);
        float sc = 1.0 / 11.0;
        vec2 uvX = vTP.zy * sc; uvX.x *= sgn.x;
        vec2 uvY = vTP.xz * sc; uvY.x *= sgn.y;
        vec2 uvZ = vTP.xy * sc; uvZ.x *= -sgn.z;
        float k2 = 0.11;
        float viewDist = length(vViewPosition);
        float farK = smoothstep(50.0, 360.0, viewDist);
        float closeK = 1.0 - smoothstep(7.0, 47.0, viewDist);
        float grain = texture2D(tArm, vTP.xz * .34 + vTP.y * vec2(.18,-.51)).r;
        float mlum = .19, lum = .16, rockAO = 1.;
        vec3 rock = vec3(.12), arm = vec3(.9,.91,0.);
        // On a meadow the triplanar basalt layers are completely hidden. Avoid those samples.
        bool meadow = tN.y>.94 && vTP.y>10. && vBurn<.01;
        if (!meadow) {
        vec3 alb = texture2D(tAlb, uvX).rgb * bw.x + texture2D(tAlb, uvY).rgb * bw.y + texture2D(tAlb, uvZ).rgb * bw.z;
        vec3 macro = texture2D(tAlb, uvX * k2 + 0.31).rgb * bw.x + texture2D(tAlb, uvY * k2 + 0.57).rgb * bw.y + texture2D(tAlb, uvZ * k2 + 0.13).rgb * bw.z;
        // a second, larger and turned copy of the photo, blended in patches, so the 11 m tiles stop reading as a grid
        vec3 alb2 = texture2D(tAlb, uvX.yx * 0.43 + 0.71).rgb * bw.x + texture2D(tAlb, uvY.yx * 0.43 + 0.29).rgb * bw.y + texture2D(tAlb, uvZ.yx * 0.43 + 0.83).rgb * bw.z;
        float tileMix = smoothstep(0.3, 0.7, dot(macro, vec3(0.6, 0.3, 0.1)) + (texture2D(tAlb, vTP.xz * 0.0031 + vTP.y * 0.004).g - 0.5));
        alb = mix(alb, alb2, tileMix);
        // far away the photo detail turns into a repeating speckle; fade to the broad pattern instead
        // Fine grit picked out by the raking sun. The large projection changes with the rock strata.
        alb = mix(alb, mix(macro, vec3(.232,.145,.084),.44), farK);
        alb *= 1.0 + (grain-.91)*1.2*closeK;
        lum = dot(alb, vec3(0.299, 0.587, 0.114));
        mlum = dot(macro, vec3(0.299, 0.587, 0.114));
        arm = texture2D(tArm, uvX).rgb * bw.x + texture2D(tArm, uvY).rgb * bw.y + texture2D(tArm, uvZ).rgb * bw.z;
        rockAO = mix(1.0, arm.r, 0.8 * (1.0 - farK * 0.85));
        // dark basalt in beds: thin pale partings between thick dark flows
        rock = mix(vec3(lum), alb, 0.38) * (.7 + mlum * 1.05) * vec3(.95,.98,1.06);
        // basalt flows in thick beds, with thin red-brown tuff partings between them
        // beds of uneven thickness that swell, thin and dip gently along the coast
        float warp = (texture2D(tAlb, vTP.xz * 0.0019 + 0.4).r - 0.5) * 34.0 + (texture2D(tAlb, vTP.zx * 0.0007).g - 0.5) * 60.0;
        float by = vTP.y + warp;
        float bed = by / 19.0 + 0.45 * sin(by / 7.3) + mlum * 0.3;
        float bf = fract(bed);
        float parting = 1.0 - smoothstep(0.0, 0.05, bf) * (1.0 - smoothstep(0.93, 1.0, bf));
        parting *= smoothstep(0.25, 0.6, texture2D(tAlb, vTP.xz * 0.004 + vec2(0.0, floor(bed) * 0.37)).r);
        rock *= mix(0.86, 1.04, smoothstep(0.08, 0.7, bf));
        rock = mix(rock, rock * vec3(1.4, 1.08, 0.84) + 0.02, parting * 0.6);
        // green streaks where grass clings to ledges on the cliff
        float ledge = smoothstep(0.28, 0.5, tN.y) * smoothstep(0.45, 0.7, mlum + lum * 0.5) * step(6.0, vTP.y);
        rock = mix(rock, vec3(0.13, 0.17, 0.06) * (0.7 + lum), ledge * 0.85);
        // moss in streaks and cushions down the faces, thickest where water seeps out of the beds
        float mossN = texture2D(tAlb, vTP.xz * 0.011 + vTP.y * 0.009).g + texture2D(tAlb, vec2(vTP.x + vTP.z, vTP.y * 2.6) * 0.006).r * 0.7 - 0.85;
        float mossAmt = uMoss * smoothstep(-0.25, 0.35, tN.y * 0.8 + mossN * 0.9 + parting * 0.25) * smoothstep(7.0, 26.0, vTP.y);
        rock = mix(rock, vec3(0.06, 0.12, 0.025) * (0.55 + lum * 1.3), clamp(mossAmt * 1.15, 0.0, 0.92));
        }

        // grass: photo texture pulled toward Faroe greens, lush to sun-bleached in broad patches
        vec2 gUv = vTP.xz / 4.5;
        vec3 g = texture2D(tGrass, gUv).rgb;
        vec2 meadowUV=mat2(.8,-.6,.6,.8)*gUv*.068 + tN.xz*.078;
        vec3 gFar = texture2D(tGrass, meadowUV).rgb;
        vec3 turf=texture2D(tGrass, gUv.yx*3.4+vec2(.12,.41)).rgb;
        g=mix(g,turf,.45*closeK);
        g=mix(g,gFar,farK*.56);
        float glum = dot(g, vec3(0.299, 0.587, 0.114));
        float patchN = texture2D(tAlb, vTP.xz * 0.0009 + 0.2).r + dot(gFar, vec3(0.33)) - 0.75;
        vec3 lush = vec3(.066, .172, .038);
        vec3 bleached = vec3(.27, .274, .088);
        float heath=texture2D(tFoam,vTP.xz*.0021).r;
        vec3 grassCol = mix(lush, bleached, smoothstep(-0.54, 0.14, patchN+heath*.35)) * (0.43 + glum * 1.8);
        grassCol = mix(grassCol, g * vec3(.42, .536, .31), .22);
        grassCol *= mix(1., .65 + glum*.45, closeK);
        float grassAmt = smoothstep(0.6 - uMoss * 0.22, 0.8 - uMoss * 0.18, tN.y + (glum - 0.45) * 0.3) * smoothstep(4.0, 10.0, vTP.y);
        float floorMix=smoothstep(.26,.7,tN.y);
        float scorch=smoothstep(.02,.88,vBurn*(.66+grain*.42))*floorMix;
        vec3 cutSlope=vec3(0.);
        if(floorMix < 1.) {
          for(int i=0; i<${MARKS}; ++i) {
            if(i>=uCutCount) break;
            vec3 rel=(vTP-uCuts[i].xyz)*uCuts[i].w;
            float falloff=1.-smoothstep(.2,1.,length(rel)+clamp((mlum-.18)*.5,-.09,.09));
            scorch=max(scorch,falloff*(1.-floorMix)*.73);
            cutSlope-=(rel-tN*dot(rel,tN))*falloff*(1.-floorMix)*.95;
          }
        }
        grassAmt*=1.0-scorch;
        vec3 col = mix(rock, grassCol, grassAmt);
        col=mix(col,rock*vec3(.48,.41,.38)*(.68+grain*.47),scorch);
        #ifdef USE_FOG
        if (viewDist < 46.) {
          vec2 ground = cameraPosition.xz + (vec4(vFogView,0.)*viewMatrix).xz;
          vec2 offset = ground-uBody.xy;
          vec2 body = vec2(dot(offset,uBody.zw)*.24, dot(offset,vec2(uBody.w,-uBody.z))*.58);
          vec2 feet = ground-uFoot.xz;
          float shade = .63*(1.-smoothstep(.01,1.,dot(body,body)));
          shade += .73*(1.-smoothstep(0.,.57,dot(feet,feet))) * (1.-smoothstep(.1,2.8,abs(vTP.y-uFoot.y)));
          col *= 1.-min(.79,shade)*(1.-smoothstep(30.,46.,viewDist));
        }
        #endif

        // Worn path up from the quay, splitting into lanes and a central green.
        vec2 port=vTP.xz-vec2(${VX}.0,${VZ}.0);
        if(port.x > -155. && port.x < 105. && abs(port.y)<115.) {
          float noiseEdge=.44*sin(port.x*.67)+.31*cos(port.y*1.32)+.5*mlum;
          float track=max(abs(port.y-3.*sin(port.x*.054))-4.,port.x-63.);
          float lane=max(abs(abs(port.y)-51.-2.*sin(port.x*.08))-2.7,-port.x-118.);
          float crossRoad=max(abs(port.x+24.+2.*sin(port.y*.12))-2.8,abs(port.y)-104.);
          float plaza=abs(length(port-vec2(18.,0.))-18.)-3.;
          float wear=1.-smoothstep(-1.,1.6,min(min(track,lane),min(crossRoad,plaza))+noiseEdge);
          col=mix(col,vec3(.34,.21,.11)*(.66+mlum),wear*.76*(1.-vBurn));
        }
        // wet rock, the tide line, and foam working at the foot of the cliffs
        float wet = 1.0 - smoothstep(0.3, 5.0 + mlum * 3.0, vTP.y);
        col *= mix(1.0, 0.4, wet * (1.0 - grassAmt));
        col = mix(col, vec3(0.03, 0.045, 0.03), (1.0 - smoothstep(-0.3, 1.4, vTP.y)) * 0.6);
        if (vTP.y<5.) {
        float fn = texture2D(tFoam, vTP.xz * 0.02 + vec2(uTime * 0.012, -uTime * 0.008)).r + texture2D(tFoam, vTP.zx * 0.05 - uTime * 0.02).g * 0.5;
        float surge = 1.6 + 0.9 * sin(uTime * 0.8 + vTP.x * 0.03 + vTP.z * 0.02);
        float foam = smoothstep(-0.8, 0.2, vTP.y) * (1.0 - smoothstep(0.4, surge, vTP.y)) * smoothstep(0.55, 1.0, fn);
        col = mix(col, vec3(0.85, 0.88, 0.88), foam * 0.85);
        }
        diffuseColor.rgb = col;
        #endif`,
      )
      .replace(
        "#include <roughnessmap_fragment>",
        /* glsl */ `
        float roughnessFactor = mix(clamp(arm.g * 1.05, 0.6, 1.0), 0.95, grassAmt);
        roughnessFactor = mix(roughnessFactor, 0.25, wet * (1.0 - grassAmt) * 0.85);`,
      )
      .replace(
        "#include <normal_fragment_maps>",
        /* glsl */ `
        {
          #if FALLBACK_STEP == 0
          vec3 wnR = tN;
          if (!meadow) {
          // close up the 11 m photo relief; further out a ten-times larger copy, so the lighting has no grid
          vec3 nX = mix(texture2D(tNor, uvX).xyz, texture2D(tNor, uvX * k2 + 0.31).xyz, farK) * 2.0 - 1.0;
          vec3 nY = mix(texture2D(tNor, uvY).xyz, texture2D(tNor, uvY * k2 + 0.57).xyz, farK) * 2.0 - 1.0;
          vec3 nZ = mix(texture2D(tNor, uvZ).xyz, texture2D(tNor, uvZ * k2 + 0.13).xyz, farK) * 2.0 - 1.0;
          nX.x *= sgn.x; nY.x *= sgn.y; nZ.x *= -sgn.z;
          nX = vec3(nX.xy + tN.zy, abs(nX.z) * tN.x);
          nY = vec3(nY.xy + tN.xz, abs(nY.z) * tN.y);
          nZ = vec3(nZ.xy + tN.xy, abs(nZ.z) * tN.z);
          wnR = normalize(nX.zyx * bw.x + nY.xzy * bw.y + nZ.xyz * bw.z);
          }
          vec3 gn = texture2D(tGrassN, gUv).xyz * 2.0 - 1.0;
          gn.xy+= (texture2D(tGrassN,gUv.yx*3.4+vec2(.12,.41)).yx*2.0-1.0)*.38*closeK;
          gn.xy*=mix(.94,.14,farK);
          vec3 wnG = normalize(vec3(gn.x + tN.x, tN.y, -gn.y + tN.z));
          vec3 wn = normalize(mix(wnR, wnG, grassAmt)+cutSlope);
          normal = normalize((viewMatrix * vec4(wn, 0.0)).xyz);
          #endif
        }`,
      )
      .replace(
        "#include <aomap_fragment>",
        /* glsl */ `
        float ao = mix(rockAO, 1.0, grassAmt);
        reflectedLight.indirectDiffuse *= ao;
        reflectedLight.indirectSpecular *= ao;
        reflectedLight.directDiffuse *= mix(1.0, ao, 0.5);`,
      )
      .replace(
        "#include <fog_fragment>",
        /* glsl */ `#include <fog_fragment>
        #ifdef USE_FOG
          // a newly built island comes out of the haze instead of popping in
          gl_FragColor.rgb = mix(hazeColor(fogDirW), gl_FragColor.rgb, uAppear);
        #endif`,
      );
  };
  // the GLSL differs by the captured sink, which the default cache key (the function text) cannot see
  mat.customProgramCacheKey = () => "terrain|" + sink;
  fallbackSteps(mat,2,(m,step)=>{
    if(step === 2) {
      m.onBeforeCompile = () => {};
      (m as THREE.MeshStandardMaterial).color.setHex(0x81765b);
    }
  });
  return mat;
}

// ---------- waterfall: a ribbon of falling water with mist where it hits the sea ----------
let fallShared: { mat: THREE.ShaderMaterial; mist: THREE.Texture } | null = null;
function fallMaterial(sink: string, time: { value: number }, fog: THREE.FogExp2, haze: string) {
  if (fallShared) return fallShared;
  const noise = new THREE.TextureLoader().load(asset("/textures/waternormals.jpg"));
  noise.wrapS = noise.wrapT = THREE.RepeatWrapping;
  const mat = new THREE.ShaderMaterial({
    name:'waterfall',
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    uniforms: { uTime: time, uNoise: { value: noise }, uFogDensity: { value: fog.density } },
    vertexShader: /* glsl */ `
      uniform float uFogDensity;
      varying vec2 vUv;
      varying float vFog;
      varying vec3 vView;
      void main() {
        vUv = uv;
        vec4 rw = modelMatrix * vec4(position, 1.0);
        ${sink}
        vView = rw.xyz - cameraPosition;
        vec4 mv = viewMatrix * rw;
        gl_Position = projectionMatrix * mv;
        vFog = 1.0 - exp(-pow(length(mv.xyz) * uFogDensity, 2.0));
      }`,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform sampler2D uNoise;
      varying vec2 vUv;
      varying float vFog;
      varying vec3 vView;
      ${haze}
      void main() {
        float v = 1.0 - vUv.y;
        float edge = smoothstep(0.0, 0.23, vUv.x) * (1.0-smoothstep(.77,1.0,vUv.x));
        v=sqrt(v+.006)-.077;
        float n1 = texture2D(uNoise, vec2(vUv.x * 1.6, v * 2.2 - uTime * 0.55)).r;
        float n2 = texture2D(uNoise, vec2(vUv.x * 4.0 + 0.3, v * 0.9 - uTime * 0.9)).g;
        float ribbons = texture2D(uNoise,vec2(vUv.x*9.2,v*.48-uTime*.32)).r;
        float streak = smoothstep(0.32, 0.85, n1 * 0.5 + n2 * 0.48 + ribbons*.23);
        float veil=texture2D(uNoise,vec2(vUv.x*2.6,v*.18-uTime*.095)).g;
        float a = smoothstep(.08,.86,edge+veil*.35-.15) * (0.33 + streak * 0.55) * smoothstep(0.0, 0.026, v);
        a *= 1.0 - smoothstep(0.85, 1.0, v) * mix(.35,.62,ribbons);
        // white water catching the evening light
        vec3 c = mix(vec3(0.27,0.54,0.64), vec3(1.68,1.56,1.38), streak*.8+veil*.25);
        gl_FragColor = vec4(mix(c, hazeColor(vView), clamp(vFog, 0.0, 1.0)), a);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  });
  const cv = document.createElement("canvas");
  cv.width = cv.height = 128;
  const g = cv.getContext("2d")!;
  const grd = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  grd.addColorStop(0, "rgba(255,255,255,0.55)");
  grd.addColorStop(0.5, "rgba(255,255,255,0.18)");
  grd.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = grd;
  g.fillRect(0, 0, 128, 128);
  fallShared = { mat, mist: new THREE.CanvasTexture(cv) };
  return fallShared;
}

export function makeWaterfall(
  top: THREE.Vector3,
  out: THREE.Vector2,
  height: number,
  look: { sink: string; time: { value: number }; fog: THREE.FogExp2; haze: string },
  width = 7,
  /** the ground in the same frame as `top`; where the face is not sheer the water slides down it */
  ground?: (x: number, z: number) => number,
) {
  const { mat, mist: mistTex } = fallMaterial(look.sink, look.time, look.fog, look.haze);
  const segs = 48;
  const geo = new THREE.PlaneGeometry(1, 1, 10, segs);
  const P = geo.attributes.position;
  const spread = Math.min(1.6, 0.6 + height / 220);
  // How far out from the lip each row hangs: it shoots out over the edge, then falls just clear of the
  // face. On a slope (a crater's inner wall, the side of a gorge) a free fall would vanish into the rock,
  // so each row also keeps clear of the first point out where the ground has dropped below it.
  const reach = new Float32Array(segs + 1);
  let far = 0;
  for (let r = 0; r <= segs; r++) {
    const v = r / segs;
    const y = height * (1 - v);
    let o = 2 + Math.sqrt(v) * 16 * spread;
    if (ground) {
      let d = 0;
      while (d < 700 && ground(top.x + out.x * d, top.z + out.y * d) > y - 1.5) d += 1.5;
      o = Math.max(o, d + 2.5);
    }
    far = Math.max(far, o);
    reach[r] = far;
  }
  for (let i = 0; i < P.count; i++) {
    const u = P.getX(i) + 0.5; // 0..1 across
    const v = 0.5 - P.getY(i); // 0 top .. 1 bottom
    const w = width + v * width * 1.85 * spread;
    const y = height * (1 - v);
    const crest = Math.sin(u*18+v*3)*.052+Math.sin(u*9)*.069;
    P.setXYZ(i, (u - 0.5) * w + v*Math.sin(v*6)*width*.14, y, reach[Math.round(v * segs)] + crest*w);
  }
  geo.computeBoundingSphere();
  const ribbon = new THREE.Mesh(geo, mat);
  ribbon.position.copy(top);
  ribbon.rotation.y = Math.atan2(out.x, out.y);

  // mist at the foot, soft puffs that swell and fade
  const mist = new THREE.Group();
  const puffs: { s: THREE.Sprite; ph: number; base: number }[] = [];
  const big = Math.min(2, 0.7 + height / 300);
  for (let i = 0; i < 8; i++) {
    const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: mistTex, color: 0xf0dccf, transparent: true, depthWrite: false, opacity: 0.5 }));
    const base = (18 + i * 6) * big;
    s.scale.setScalar(base);
    s.position.set((Math.random() - 0.5) * width*1.8, (4 + i * 2) * big, reach[segs] - 4 * spread + Math.random() * 12 * spread);
    mist.add(s);
    puffs.push({ s, ph: Math.random() * 6, base });
  }
  mist.position.set(top.x, 0, top.z);
  mist.rotation.y = ribbon.rotation.y;
  const wp = new THREE.Vector3();
  const update = (t: number, focus?: THREE.Vector3) => {
    // sprites do not sink with the land, so far away they would hang in the air
    if (focus) {
      mist.getWorldPosition(wp);
      mist.visible = Math.hypot(wp.x - focus.x, wp.z - focus.z) < 2200;
      if (!mist.visible) return;
    }
    for (const p of puffs) {
      const k = (t*.19+p.ph)%1;
      p.s.position.y=(.08+k*.54)*p.base;
      p.s.scale.setScalar(p.base * (.64 + k * .85));
      p.s.material.opacity = .68*Math.sin(k*Math.PI);
    }
  };
  // where its roar comes from: the nearest point of the falling sheet, which runs from the lip out to the foot
  const lipL = new THREE.Vector3(0, height, reach[0]), footL = new THREE.Vector3(0, 0, reach[segs]);
  const A = new THREE.Vector3(), B = new THREE.Vector3();
  const nearest = (p: THREE.Vector3, out: THREE.Vector3) => {
    A.copy(lipL).applyMatrix4(ribbon.matrixWorld);
    B.copy(footL).applyMatrix4(ribbon.matrixWorld).sub(A);
    const k = THREE.MathUtils.clamp(out.copy(p).sub(A).dot(B) / B.lengthSq(), 0, 1);
    out.copy(A).addScaledVector(B, k);
    return out.distanceTo(p);
  };
  return { ribbon, mist, update, nearest };
}

export function createIsland(
  scene: THREE.Scene,
  opts: { rockMat: THREE.MeshStandardMaterial; rockTex: RockTextures; sink: string; fog: THREE.FogExp2; haze: string },
): Island {
  const group = new THREE.Group();
  scene.add(group);
  const time = { value: 0 };

  // the walker's headland and the waterfall on the far wall of the cove
  const coastPoint = coast.point;
  const wf = coastPoint(COVE_TH - 0.085, 0);
  fallOut = new THREE.Vector2(wf.nx, wf.nz).normalize();
  fallTop = new THREE.Vector3(wf.x, 0, wf.z);

  // ---------- terrain grid ----------
  const vx = GX + 1, vz = GZ + 1;
  const heights = new Float32Array(vx * vz);
  const dx = 6, dz = (EXT_Z * 2) / GZ;
  for (let j = 0; j < vz; j++)
    for (let i = 0; i < vx; i++) heights[i + j * vx] = rawHeight(-EXT_X + i * dx, -EXT_Z + j * dz);

  const localHeight = (x: number, z: number) => {
    const fx = (x + EXT_X) / dx, fz = (z + EXT_Z) / dz;
    if (fx < 0 || fz < 0 || fx >= GX || fz >= GZ) return -60;
    const i = Math.floor(fx), j = Math.floor(fz);
    const tx = fx - i, tz = fz - j;
    const h00 = heights[i + j * vx], h10 = heights[i + 1 + j * vx];
    const h01 = heights[i + (j + 1) * vx], h11 = heights[i + 1 + (j + 1) * vx];
    // same split as the mesh triangles, so the ground under your feet matches what you see
    if (tx + tz <= 1) return h00 + (h10 - h00) * tx + (h01 - h00) * tz;
    return h11 + (h01 - h11) * (1 - tx) + (h10 - h11) * (1 - tz);
  };
  const localNormalY = (x: number, z: number) => {
    const e = 2;
    const gx = (localHeight(x + e, z) - localHeight(x - e, z)) / (2 * e);
    const gz = (localHeight(x, z + e) - localHeight(x, z - e)) / (2 * e);
    return 1 / Math.hypot(gx, 1, gz);
  };

  const tgeo = new THREE.BufferGeometry();
  const tp = new Float32Array(vx * vz * 3);
  for (let j = 0; j < vz; j++)
    for (let i = 0; i < vx; i++) {
      const k = (i + j * vx) * 3;
      tp[k] = -EXT_X + i * dx;
      tp[k + 1] = heights[i + j * vx];
      tp[k + 2] = -EXT_Z + j * dz;
    }
  const tidx: number[] = [];
  // Spatial draw ranges share vertices and normals (and later, damage). The view out to
  // sea shouldn't have to draw the entire island behind the camera to show one headland.
  const ranges: { start:number; count:number; box: THREE.Box3 }[] = [];
  const tile = 58;
  for (let z = 0; z < GZ; z += tile) for (let x = 0; x < GX; x += tile) {
    const start = tidx.length, xmax = Math.min(x + tile,GX), zmax = Math.min(z + tile,GZ);
    let high = -60;
    for (let j = z; j < zmax; j++) for (let i = x; i < xmax; i++) {
      const a = i + j * vx, b = a + 1, c = a + vx, d = c + 1;
      const top = Math.max(heights[a],heights[b],heights[c],heights[d]);
      if (top < -20) continue;
      high = Math.max(high,top);
      tidx.push(a,c,b,b,c,d);
    }
    if (tidx.length > start) ranges.push({ start, count: tidx.length-start, box: new THREE.Box3(
      new THREE.Vector3(-EXT_X+x*dx,-62,-EXT_Z+z*dz),
      new THREE.Vector3(-EXT_X+xmax*dx,high+16,-EXT_Z+zmax*dz)) });
  }
  tgeo.setAttribute("position", new THREE.BufferAttribute(tp, 3));
  tgeo.setIndex(tidx);
  tgeo.computeVertexNormals();
  const terrain = new THREE.Mesh(tgeo, terrainMaterial(opts.rockTex, opts.sink, time, 0.15));
  registerGround(group,{nx:vx,nz:vz,x0:-EXT_X,z0:-EXT_Z,cell:dx,heights},terrain.material.userData.marks,terrain);
  const tiles = ranges.map(({start,count,box}) => {
    const g = new THREE.BufferGeometry();
    for (const [name,attr] of Object.entries(tgeo.attributes)) g.setAttribute(name,attr);
    g.setIndex(tgeo.index);
    g.setDrawRange(start,count);
    g.boundingSphere = box.getBoundingSphere(new THREE.Sphere());
    const mesh = new THREE.Mesh(g,terrain.material);
    mesh.layers.enable(2);
    mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    group.add(mesh);
    return {mesh,box};
  });
  const tileBox = new THREE.Box3();
  const village=buildVillage(group,localHeight);
  group.userData.protectedGround=village.foundation;

  // ---------- the walker's spot and the view out to sea ----------
  const sp = coastPoint(SPOT_TH, 26);
  const spotLocal = new THREE.Vector3(sp.x, 0, sp.z);
  spotLocal.y = localHeight(sp.x, sp.z);
  const F = new THREE.Vector3(sp.nx, 0, sp.nz).normalize();
  const R = new THREE.Vector3().crossVectors(F, new THREE.Vector3(0, 1, 0)).normalize();
  const at = (fwd: number, right: number) => spotLocal.clone().addScaledVector(F, fwd).addScaledVector(R, right);
  const yawAlong = (fwd: number, right: number) => Math.atan2(-(F.z * fwd + R.z * right), F.x * fwd + R.x * right);

  // ---------- landmarks ----------
  const landmarks: Landmark[] = [];
  const add = (p: THREE.Vector3, yaw: number, sdf: SDF, radius: number, top: number, cell: number, bounds: [number, number, number][], seed: number) => {
    const lm: Landmark = { cx: p.x, cz: p.z, yaw, sdf, radius, top };
    landmarks.push(lm);
    group.add(meshLandmark(lm, opts.rockMat, cell, bounds, seed));
  };
  const V = (x: number, y: number, z: number): [number, number, number] => [x, y, z];
  // the sea arch, side-on to the headland so you look through it
  add(at(560, -300), yawAlong(0.35, 1), archSDF(190, 105, 46, 310), 120, 125, 3.2, [V(-115, -14, -50), V(115, 135, 50)], 310);
  // its sharp little neighbour
  add(at(660, -150), 0.4, columnSDF(20, 120, 0.12, 320), 40, 130, 3, [V(-48, -12, -48), V(60, 140, 48)], 320);
  // the great blade, its sheer face toward you
  add(at(1250, 160), yawAlong(0.25, 1), bladeSDF(420, 300, 120, 330), 230, 330, 4.2, [V(-235, -14, -80), V(235, 345, 140)], 330);
  // tall columns further along the coast
  add(at(860, 520), 1.2, columnSDF(42, 205, -0.06, 340), 80, 215, 4, [V(-90, -12, -90), V(90, 225, 90)], 340);
  add(at(1900, -820), 2.1, columnSDF(55, 250, 0.08, 350), 100, 265, 4.5, [V(-110, -12, -110), V(130, 275, 110)], 350);
  add(at(300, 760), 0.7, columnSDF(28, 130, 0.1, 360), 55, 140, 3.2, [V(-60, -12, -60), V(70, 150, 60)], 360);

  const reflections = seaReflections(landmarks.length+1,time);
  // The arch has two distinct feet with a gap through which the sun still reaches the sea.
  const reflect = (lm:Landmark, i:number, offset:number, radius:number) => {
    const m = new THREE.Matrix4().makeScale(radius*3.74,lm.top,radius*3.74);
    m.setPosition(lm.cx+offset*Math.cos(lm.yaw),0,lm.cz-offset*Math.sin(lm.yaw));
    reflections.setMatrixAt(i,m);
  };
  reflect(landmarks[0],0,-72,21);
  reflect(landmarks[0],1,63,28);
  for (let i=1;i<landmarks.length;i++) reflect(landmarks[i],i+1,0,landmarks[i].radius*(i===2 ? .77 : .54));
  group.add(reflections);

  // ---------- waterfall ----------
  const wfTopH = localHeight(wf.x - wf.nx * 14, wf.z - wf.nz * 14);
  const waterfall = makeWaterfall(
    new THREE.Vector3(wf.x - wf.nx * 14, 0, wf.z - wf.nz * 14),
    fallOut,
    wfTopH - 0.5,
    { sink: opts.sink, time, fog: opts.fog, haze: opts.haze },
    7,
    localHeight,
  );
  group.add(waterfall.ribbon, waterfall.mist);
  // Three independent chutes spill from the tallest seaward shelf north of the cove.
  const cascades=[waterfall];
  let lip=-.77, highest=-Infinity;
  for(let i=0;i<36;i++) {
    const th=-.75-i*.017, p=coastPoint(th,22);
    const h=localHeight(p.x,p.z);
    if(h>highest){highest=h;lip=th;}
  }
  for(const [offset,width] of [[-.025,13],[0,26],[.029,10]]) {
    const p=coastPoint(lip+offset,22);
    const cascade=makeWaterfall(new THREE.Vector3(p.x,0,p.z),new THREE.Vector2(p.nx,p.nz),localHeight(p.x,p.z)+.4,
      {sink:opts.sink,time,fog:opts.fog,haze:opts.haze},width,localHeight);
    cascade.ribbon.name='north-cascade';
    group.add(cascade.ribbon,cascade.mist);
    cascades.push(cascade);
  }
  const nearestPoint=new THREE.Vector3();

  // ---------- placement and wrapping ----------
  // the world origin, where a new flight starts, lies out at sea in front of the walker
  const start = at(170, -20);
  const origin = start.clone().multiplyScalar(-1).setY(0);
  group.position.copy(origin);
  const toArch = at(560, -300).sub(start);
  const startHeading = Math.atan2(toArch.x, toArch.z);
  const spot = new THREE.Vector3();
  const updateSpot = () => spot.copy(spotLocal).add(group.position);
  updateSpot();

  const _l = new THREE.Vector3();
  const toLm = (lm: Landmark, x: number, y: number, z: number) => {
    const lx = x - group.position.x - lm.cx, lz = z - group.position.z - lm.cz;
    const c = Math.cos(lm.yaw), s = Math.sin(lm.yaw);
    // inverse of the mesh's rotation about Y
    return _l.set(c * lx - s * lz, y, s * lx + c * lz);
  };

  const island: Island = {
    group,
    spot,
    facing: F,
    startHeading,
    moved: false,
    heightAt(x, z) {
      return localHeight(x - group.position.x, z - group.position.z);
    },
    nearestFall(p,out) {
      let best=Infinity;
      for(const fall of cascades){const d=fall.nearest(p,nearestPoint);if(d<best){best=d;out.copy(nearestPoint);}}
      return best;
    },
    collide(p, r, n) {
      let best = 0;
      // ground and cliffs
      const lx = p.x - group.position.x, lz = p.z - group.position.z;
      best=village.contact(lx,p.y,lz,r,n);
      const h = localHeight(lx, lz);
      if (h > -40 && p.y - r < h + 30) {
        const e = 3;
        const gx = (localHeight(lx + e, lz) - localHeight(lx - e, lz)) / (2 * e);
        const gz = (localHeight(lx, lz + e) - localHeight(lx, lz - e)) / (2 * e);
        const inv = 1 / Math.hypot(gx, 1, gz);
        const dist = (p.y - h) * inv;
        if (r-dist > best) {
          best = r - dist;
          n.set(-gx * inv, inv, -gz * inv);
        }
      }
      // the stacks and the arch
      for (const lm of landmarks) {
        const wx = group.position.x + lm.cx, wz = group.position.z + lm.cz;
        if (Math.abs(p.x - wx) > lm.radius + r || Math.abs(p.z - wz) > lm.radius + r || p.y > lm.top + r) continue;
        const q = toLm(lm, p.x, p.y, p.z);
        if(insideCut(lm.mesh,q,r))continue;
        const qx = q.x, qy = q.y, qz = q.z;
        const d = lm.sdf(qx, qy, qz) - 1;
        if (d >= r || r - d <= best) continue;
        const e = 1.5;
        let gx = lm.sdf(qx + e, qy, qz) - lm.sdf(qx - e, qy, qz);
        const gy = lm.sdf(qx, qy + e, qz) - lm.sdf(qx, qy - e, qz);
        let gz = lm.sdf(qx, qy, qz + e) - lm.sdf(qx, qy, qz - e);
        // back to world orientation
        const c = Math.cos(lm.yaw), s = Math.sin(lm.yaw);
        const wgx = c * gx + s * gz;
        gz = -s * gx + c * gz;
        gx = wgx;
        const l = Math.hypot(gx, gy, gz) || 1;
        best = r - d;
        n.set(gx / l, gy / l, gz / l);
      }
      return best;
    },
    solid(p) {
      if (p.y < island.heightAt(p.x, p.z)) return true;
      if(village.contact(p.x-group.position.x,p.y,p.z-group.position.z,0)>0) return true;
      for (const lm of landmarks) {
        const wx = group.position.x + lm.cx, wz = group.position.z + lm.cz;
        if (Math.abs(p.x - wx) > lm.radius || Math.abs(p.z - wz) > lm.radius || p.y > lm.top) continue;
        const q = toLm(lm, p.x, p.y, p.z);
        if (!insideCut(lm.mesh,q) && lm.sdf(q.x, q.y, q.z) < 1.5) return true;
      }
      return false;
    },
    excludes(x, z, r) {
      const lx = x - group.position.x, lz = z - group.position.z;
      if(Math.hypot(lx-VX,lz-VZ)<270+r) return true;
      if (Math.abs(lx) < EXT_X + r && Math.abs(lz) < EXT_Z + r) {
        const ex = lx / RX, ez = lz / RZ;
        if (Math.hypot(ex, ez) < 1.45) return true;
      }
      for (const lm of landmarks) if (Math.hypot(lx - lm.cx, lz - lm.cz) < lm.radius + r + 30) return true;
      return false;
    },
    update(t, focus, view) {
      time.value = t;
      for(const fall of cascades) fall.update(t,focus);
      const half = ISLAND_FIELD / 2;
      let moved = false;
      for (const k of ["x", "z"] as const) {
        const d = focus[k] - group.position[k];
        if (d > half) {
          group.position[k] += ISLAND_FIELD;
          moved = true;
        } else if (d < -half) {
          group.position[k] -= ISLAND_FIELD;
          moved = true;
        }
      }
      if (moved) updateSpot();
      for (const {mesh,box} of tiles) mesh.visible = view.intersectsBox(tileBox.copy(box).translate(group.position));
      island.moved = moved;
    },
  };
  return island;
}
