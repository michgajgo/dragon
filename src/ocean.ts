import * as THREE from "three";
import { asset } from "./asset";

// Open-ocean surface: Gerstner swell in the vertex shader, scrolling detail normals, sky reflection
// with Fresnel, sun glitter, light scattering through the crests, foam and a seamless horizon.

export const WAVES: [number, number, number, number][] = [
  // dirX, dirZ, steepness, wavelength (m)
  [1.0, 0.25, 0.07, 96],
  [0.7, 0.75, 0.08, 51],
  [0.95, -0.35, 0.1, 31],
  [0.3, 1.0, 0.12, 18],
  [-0.4, 0.9, 0.12, 11],
  [0.85, 0.55, 0.1, 6.8],
];

// Same swell height for other shaders (spray, foam) so they sit on the moving surface.
export const waveHeightGLSL = /* glsl */ `
uniform vec4 uWaves[${WAVES.length}];
float waveHeight(vec2 p, float t) {
  float y = 0.0;
  float dist = length(p-cameraPosition.xz);
  for (int i = 0; i < ${WAVES.length}; i++) {
    vec4 w = uWaves[i];
    // Match the ocean mesh's distance fade. Otherwise distant reflections and foam
    // regularly sink below the surface when the corresponding swell is already flat.
    float steep = w.z * (1. - smoothstep(w.w*3.,w.w*7.,dist));
    if (steep<=0.) continue;
    float k = 6.28318 / w.w;
    float c = sqrt(9.8 / k);
    y += (steep / k) * sin(k * (dot(normalize(w.xy), p) - c * t));
  }
  return y;
}
`;
export const waveUniform = () => ({ value: WAVES.map((w) => new THREE.Vector4(...w)) });

let waterMap: THREE.Texture | undefined;
export function waterNormals() {
  if (!waterMap) {
    waterMap = new THREE.TextureLoader().load(asset('/textures/waternormals.jpg'));
    waterMap.wrapS = waterMap.wrapT = THREE.RepeatWrapping;
    waterMap.anisotropy = 8;
  }
  return waterMap;
}

/** The water below a stack reflects less sky. A narrow ribbon lying on the moving surface
 * breaks that shadow into ripples, without rendering the scene again in a mirrored camera. */
export function seaReflections(count:number, time: {value:number}) {
  const material = new THREE.ShaderMaterial({
    name:'reflections', depthWrite:false, transparent:true, side:THREE.DoubleSide, forceSinglePass:true,
    uniforms:{uTime:time, uWaves:waveUniform(), uNoise:{value:waterNormals()}},
    vertexShader: /* glsl */ `
      ${waveHeightGLSL}
      uniform float uTime;
      varying vec2 vUv, vPos;
      varying float vFade;
      void main() {
        vec2 base = (modelMatrix * instanceMatrix[3]).xz;
        float width = length(instanceMatrix[0].xyz), h = instanceMatrix[1].y;
        vec2 eye = cameraPosition.xz - base;
        float d = max(.1,length(eye));
        vec2 forward = eye / d;
        float extent = min(d*h/(max(cameraPosition.y,3.)+h), h*2.6 + width*.35);
        vUv = uv;
        vPos = base + forward*(uv.y*extent-width*.05) + vec2(-forward.y,forward.x)*position.x*width;
        vFade = smoothstep(width*.2,width*.54,d)*(1.-smoothstep(760.,1550.,d));
        vec3 world = vec3(vPos.x, waveHeight(vPos,uTime)+.16, vPos.y);
        gl_Position = projectionMatrix * viewMatrix * vec4(world,1.);
      }`,
    fragmentShader: /* glsl */ `
      uniform sampler2D uNoise;
      uniform float uTime;
      varying vec2 vUv,vPos;
      varying float vFade;
      void main() {
        vec2 ripple = texture2D(uNoise,vPos/45. + vec2(.012,-.017)*uTime).rg - .5;
        float streak = texture2D(uNoise,vPos/18.-vec2(.022,.029)*uTime).g;
        float k = vUv.y;
        float x = abs(vUv.x - .5 + ripple.x*(.44+.7*k) + (streak-.5)*.35);
        float a = (1.-smoothstep(.14,.41,x+k*.09))*(1.-smoothstep(.17,1.,k));
        a *= smoothstep(0.,.035,k)*vFade * clamp(.56+ripple.y*1.9+(streak-.5)*1.45,0.,.84);
        if(a<.008) discard;
        gl_FragColor = vec4(mix(vec3(.047,.031,.044),vec3(.058,.087,.105),k),a);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  });
  const mesh = new THREE.InstancedMesh(new THREE.PlaneGeometry(1,1,6,18),material,count);
  mesh.frustumCulled = false;
  mesh.renderOrder = -1;
  return mesh;
}

function polarGrid(rings: number, segments: number, minR: number, maxR: number) {
  const pos: number[] = [0, 0, 0];
  const idx: number[] = [];
  for (let i = 0; i < rings; i++) {
    const r = minR * (Math.pow(1 + maxR / minR, (i+1) / rings)-1);
    for (let s = 0; s < segments; s++) {
      const a = (s / segments) * Math.PI * 2;
      pos.push(Math.cos(a) * r, 0, Math.sin(a) * r);
    }
  }
  const ring = (i: number, s: number) => 1 + i * segments + (s % segments);
  for (let s = 0; s < segments; s++) idx.push(0, ring(0, s + 1), ring(0, s));
  for (let i = 0; i < rings - 1; i++) {
    for (let s = 0; s < segments; s++) {
      const a = ring(i, s);
      const b = ring(i, s + 1);
      const c = ring(i + 1, s);
      const d = ring(i + 1, s + 1);
      idx.push(a, b, c, b, d, c);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  return g;
}

const vertex = /* glsl */ `
uniform float uTime;
uniform vec4 uWaves[${WAVES.length}];
varying vec3 vWorld;
varying vec3 vNormal;
varying float vHeight;
varying float vDist;
varying float vCompression;

void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vec2 p = wp.xz;
  float dist = length(p - cameraPosition.xz);
  vec3 offset = vec3(0.0);
  vec3 tangent = vec3(1.0, 0.0, 0.0);
  vec3 binormal = vec3(0.0, 0.0, 1.0);
  for (int i = 0; i < ${WAVES.length}; i++) {
    vec4 w = uWaves[i];
    float L = w.w;
    // fade short waves where the grid gets too coarse to carry them
    float fade = 1.0 - smoothstep(L * 3.0, L * 7.0, dist);
    float steep = w.z * fade;
    if (steep <= 0.0) continue;
    float k = 6.28318 / L;
    float c = sqrt(9.8 / k);
    vec2 d = normalize(w.xy);
    float f = k * (dot(d, p) - c * uTime);
    float a = steep / k;
    float cf = cos(f);
    float sf = sin(f);
    offset += vec3(d.x * a * cf, a * sf, d.y * a * cf);
    tangent += vec3(-d.x * d.x * steep * sf, d.x * steep * cf, -d.x * d.y * steep * sf);
    binormal += vec3(-d.x * d.y * steep * sf, d.y * steep * cf, -d.y * d.y * steep * sf);
  }
  wp.xyz += offset;
  vWorld = wp.xyz;
  vNormal = normalize(cross(binormal, tangent));
  vHeight = offset.y;
  vCompression = 1. - tangent.x*binormal.z + tangent.z*binormal.x;
  vDist = dist;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const fragment = /* glsl */ `
uniform float uTime;
uniform sampler2D uNormals;
uniform samplerCube uSky;
uniform sampler2D uMirror;
uniform mat4 uMirrorVP;
uniform float uReflection;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uDeep;
uniform vec3 uScatter;
uniform float uFogDensity;
varying vec3 vWorld;
varying vec3 vNormal;
varying float vHeight;
varying float vDist;
varying float vCompression;

vec3 detail(vec2 uv, float t, float dist) {
  vec3 n0 = texture2D(uNormals, uv / 31.0 + vec2(t / 41.0, t / 57.0)).rgb;
  mat2 twist=mat2(.8,.6,-.6,.8);
  vec3 n1 = texture2D(uNormals, twist*uv / 13.0 - vec2(t / 37.0, -t / 29.0)).rgb;
  n1.xy = (n1.xy-.5)*twist+.5;
  vec3 n2 = texture2D(uNormals, uv / 97.0 + vec2(-t / 160.0, t / 140.0)).rgb;
  vec3 n3 = texture2D(uNormals, uv / 5.3 + vec2(t / 19.0, t / 23.0)).rgb;
  // close by, a fine chop breaks the reflections into sparkle; without it the swell looks glossy, like oil
  float fine = 1.0 - smoothstep(20.0, 140.0, dist);
  vec3 n4 = texture2D(uNormals, uv / 1.7 + vec2(-t / 6.0, t / 7.5)).rgb;
  // the broad layer only a little: on its own it rolls the light into slow swirls that look oily
  vec3 n = (n0 + n1 + n2 * 0.35 + n3 * 1.15 + n4 * fine) / (3.5 + fine) * 2.0 - 1.0;
  return n.xzy;
}

void main() {
  vec3 V = normalize(cameraPosition - vWorld);
  vec3 d = detail(vWorld.xz, uTime, vDist);
  float detailAmt = mix(.91, 0.26, smoothstep(26.0, 1450.0, vDist));
  vec3 N = normalize(vNormal + vec3(d.x, 0.0, d.z) * detailAmt);
  if (dot(N, V) < 0.02) N = normalize(N + V * (0.02 - dot(N, V)));

  vec3 L = normalize(uSunDir);
  vec3 R = reflect(-V, N);
  R.y = max(R.y, 0.015);
  vec3 sky = textureCube(uSky, R).rgb;
  // up close the facets mirror a softer, greyer sky: full-strength sunset colours in every ripple read as an oil film
  sky = mix(vec3(dot(sky, vec3(0.3, 0.55, 0.15))), sky, mix(0.6, 1.0, smoothstep(60.0, 900.0, vDist)));

  float cosV = clamp(dot(N, V), 0.0, 1.0);
  float fresnel = 0.026 + 0.94 * pow(1.0 - cosV, 4.15);
  fresnel = mix(fresnel, 0.6, smoothstep(2500.0, 7000.0, vDist));

  // body colour: ambient from the sky above plus light scattered through the wave
  vec3 ambient = textureCube(uSky, vec3(0.0, 1.0, 0.0)).rgb;
  float diffuse = max(dot(N, L), 0.0) * 0.3 + 0.7;
  vec3 body = uDeep * diffuse * (0.5 + 0.8 * ambient);
  // Short paths through crests are jade, the hollow between swells is blue.
  body *= mix(vec3(.76,.72,1.06),vec3(.95,1.32,1.16),smoothstep(-1.65,1.7,vHeight));
  // the crests glow a little more than the troughs, without the troughs going black
  float crest = clamp(vHeight * 0.18 + 0.55, 0.3, 1.0);
  float through = pow(max(dot(V, -L + N * 0.6), 0.0), 3.0) * crest;
  float side = pow(1.0 - cosV, 2.0) * crest;
  body += uScatter * uSunColor * (through * .67 + side * .23);
  body += vec3(.004,.079,.064)*smoothstep(.04,.39,vCompression) * (.4+through);

  vec4 projected = uMirrorVP * vec4(vWorld.x,0.,vWorld.z,1.);
  if(uReflection > 0. && projected.w > 0. && vDist < 1600.) {
    vec2 tilt = (viewMatrix*vec4(N.x,0.,N.z,0.)).xz;
    vec2 uv = .5 + .5*projected.xy/projected.w + tilt*vec2(.043,.104)*mix(.7,1.2,cosV);
    vec2 border = min(uv,1.-uv);
    float fade = smoothstep(0.,.055,min(border.x,border.y))*(1.-smoothstep(900.,1600.,vDist));
    float blur = .00075+.0028*smoothstep(40.,550.,vDist);
    vec4 image = texture2D(uMirror,uv)*.54;
    image += (texture2D(uMirror,uv+vec2(blur,1.6*blur)) + texture2D(uMirror,uv-vec2(blur,1.6*blur)))*.23;
    sky += (image.rgb-sky*image.a)*fade*.94*uReflection;
  }
  vec3 col = mix(body, sky, .1+.9*fresnel);

  // sun: tight core plus broad glitter
  vec3 H = normalize(L + V);
  float nh = max(dot(N, H), 0.0);
  // Broaden highlights smaller than a pixel rather than flashing on and off.
  float variance=min(.86,6.*dot(fwidth(N),fwidth(N)));
  float spec = pow(nh,1240.*(1.-variance)) * 11.5*(1.-variance) + pow(nh, 156.) * .74;
  col += uSunColor * spec * (1.0 - smoothstep(3000.0, 9000.0, vDist) * 0.5);

  // foam on the steep crests
  if (vDist < 360.) {
    float fn0 = texture2D(uNormals, vWorld.xz / 7.0 + vec2(uTime * 0.02, -uTime * 0.015)).r;
    float fn1 = texture2D(uNormals, vWorld.xz / 2.3 - vec2(uTime * 0.03)).g;
    // sparse whitecaps, torn into lace and thin at the edges rather than solid white patches
    float fn2 = texture2D(uNormals, vWorld.xz / 0.9 + vec2(uTime * 0.05, uTime * 0.035)).b;
    float foamMask = smoothstep(.27,.51,vCompression+.056*vHeight+(fn0-.5)*.47);
    float lace = fn1*.45+fn0*.36+fn2*.19+foamMask*.11;
    float foam = foamMask * smoothstep(.58,.79,lace) * (1.0-smoothstep(95.,360.,vDist));
    col = mix(col, vec3(.82,.9,.93) * (.63+.6*ambient), foam*.8);
  }

  // haze into the horizon colour behind the surface
  vec3 hz = textureCube(uSky, normalize(vec3(-V.x, 0.02, -V.z))).rgb;
  float fog = 1.0 - exp(-pow(vDist * uFogDensity, 2.0));
  col = mix(col, hz, clamp(fog, 0.0, 1.0));

  // The camera stays above the waves. Let the submerged silhouette show through
  // the nearby water, retaining the reflected sky at glancing angles.
  float transmit=(1.-smoothstep(12.,35.,vDist))*(1.-smoothstep(7.,16.,cameraPosition.y));
  transmit *= smoothstep(.08,.39,V.y)*(1.-fresnel)*.73;
  gl_FragColor = vec4(col, 1.-transmit);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export function createOcean(skyCube: THREE.CubeTexture, sunDir: THREE.Vector3) {
  const normals = waterNormals();

  const target = new THREE.WebGLRenderTarget(1,1,{type:THREE.HalfFloatType});
  const mirror = new THREE.PerspectiveCamera(), vp = new THREE.Matrix4();
  const look = new THREE.Vector3(), clearColor = new THREE.Color();
  const sea = new THREE.Plane(new THREE.Vector3(0,1,0),.025), cut = new THREE.Plane();
  const clip = new THREE.Vector4(), corner = new THREE.Vector4();
  const pixels = matchMedia('(pointer:coarse)').matches ? 155000 : 265000;
  mirror.layers.set(2);
  let last = -Infinity;
  const material = new THREE.ShaderMaterial({
    name:'ocean',
    transparent:true,depthWrite:true,
    vertexShader: vertex,
    fragmentShader: fragment,
    uniforms: {
      uTime: { value: 0 },
      uWaves: { value: WAVES.map((w) => new THREE.Vector4(...w)) },
      uNormals: { value: normals },
      uSky: { value: skyCube },
      uMirror: {value:target.texture}, uMirrorVP:{value:vp}, uReflection:{value:0},
      uSunDir: { value: sunDir.clone() },
      uSunColor: { value: new THREE.Color(1.0, 0.73, 0.34).multiplyScalar(2.0) },
      uDeep: { value: new THREE.Color(0x0b425e) },
      uScatter: { value: new THREE.Color(0x238285) },
      uFogDensity: { value: 0.00016 },
    },
  });
  const mesh = new THREE.Mesh(polarGrid(194, 208, 5.4, 14000), material);
  mesh.frustumCulled = false;
  mesh.receiveShadow = false;
  mesh.renderOrder = -4;
  // An opaque deep-water backing behind the transparent patch prevents the
  // celestial sphere from being visible straight down in open water.
  const abyss = new THREE.Mesh(new THREE.PlaneGeometry(680,680),new THREE.MeshBasicMaterial({color:0x105468,fog:false}));
  abyss.rotation.x=-Math.PI/2;
  abyss.position.y=-23;
  mesh.add(abyss);

  // CPU copy of the swell so things can sit on / react to the water
  const heightAt = (x: number, z: number, t: number) => {
    let y = 0;
    for (const [dx, dz, steep, L] of WAVES) {
      const k = (Math.PI * 2) / L;
      const c = Math.sqrt(9.8 / k);
      const len = Math.hypot(dx, dz);
      y += (steep / k) * Math.sin(k * ((dx / len) * x + (dz / len) * z - c * t));
    }
    return y;
  };

  return {
    mesh,
    heightAt,
    reflect(renderer:THREE.WebGLRenderer,scene:THREE.Scene,camera:THREE.PerspectiveCamera) {
      const y=camera.position.y, now=performance.now();
      abyss.visible=y<16;
      const strength=THREE.MathUtils.smoothstep(y,.2,2)*(1-THREE.MathUtils.smoothstep(y,230,400));
      material.uniforms.uReflection.value=strength;
      if(!strength || now-last<(y<70?32:49)) return;
      const width=Math.min(864,Math.round(Math.sqrt(pixels*camera.aspect)));
      const height=Math.min(864,Math.round(Math.sqrt(pixels/camera.aspect)));
      if (target.width!==width || target.height!==height) target.setSize(width,height);
      last=now;
      mirror.position.copy(camera.position).setY(-y);
      camera.getWorldDirection(look); look.y*=-1;
      mirror.up.set(0,1,0).applyQuaternion(camera.quaternion); mirror.up.y*=-1;
      mirror.lookAt(look.add(mirror.position));
      mirror.projectionMatrix.copy(camera.projectionMatrix);
      mirror.updateMatrixWorld();
      // The reflected camera looks up from below; clip its near plane to the
      // sea. Otherwise underwater tile backs make giant stair-step shadows.
      cut.copy(sea).applyMatrix4(mirror.matrixWorldInverse);
      clip.set(cut.normal.x,cut.normal.y,cut.normal.z,cut.constant);
      corner.set(Math.sign(clip.x),Math.sign(clip.y),1,1).applyMatrix4(camera.projectionMatrixInverse);
      const span=clip.dot(corner);
      if(span<=.0001) { material.uniforms.uReflection.value=0; last=-Infinity; return; }
      clip.multiplyScalar(2/span);
      const e=mirror.projectionMatrix.elements;
      e[2]=clip.x; e[6]=clip.y; e[10]=clip.z+1; e[14]=clip.w;
      mirror.projectionMatrixInverse.copy(mirror.projectionMatrix).invert();
      vp.multiplyMatrices(mirror.projectionMatrix,mirror.matrixWorldInverse);
      const previous=renderer.getRenderTarget(), alpha=renderer.getClearAlpha(), shadows=renderer.shadowMap.autoUpdate;
      renderer.getClearColor(clearColor);
      renderer.shadowMap.autoUpdate=false;
      renderer.setRenderTarget(target);
      renderer.setClearColor(0,0);
      renderer.clear();
      renderer.render(scene,mirror);
      renderer.setRenderTarget(previous);
      renderer.setClearColor(clearColor,alpha);
      renderer.shadowMap.autoUpdate=shadows;
    },
    update(t: number, focus: THREE.Vector3) {
      material.uniforms.uTime.value = t;
      mesh.position.set(focus.x, 0, focus.z);
    },
  };
}
