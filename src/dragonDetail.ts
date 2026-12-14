import * as THREE from 'three';
import { refineSkin } from './figureDetail';
import { mulberry } from './noise';
import { fallbackSteps } from './shaderFallback';

const smooth = THREE.MathUtils.smoothstep;

/** Sculpt in bind space. The skin and its shadow then go through exactly the
 * same bones. The folds gather the slack behind the leading edge on landing. */
export function sculpt(mesh:THREE.SkinnedMesh) {
  const geo=refineSkin(mesh.geometry,.82);
  const {position:p,skinIndex:ids,skinWeight:weights}=geo.attributes;
  const parts=new Uint8Array(p.count*4);
  const folded=new Float32Array(p.count*3);
  const tags=mesh.skeleton.bones.map(({name})=>/wing|hp_membrana[1-4]_/.test(name)?0:
    /flap|barbatana/.test(name)?1:/dente/.test(name)?2:/tong/.test(name)?3:-1);
  for (let i=0;i<p.count;i++) {
    for (let j=0;j<4;j++) {
      const part=tags[ids.getComponent(i,j)];
      if (part>=0) parts[4*i+part]=Math.min(255,parts[4*i+part]+Math.round(weights.getComponent(i,j)*255));
    }
    const x=Math.abs(p.getX(i)), y=p.getY(i), z=p.getZ(i);
    const wing=parts[i*4]/255;
    if (wing>.001) {
      const span=smooth(x,.42,1.45)*(1-smooth(x,4.75,6.35));
      const chord=THREE.MathUtils.clamp((.39-z)/(2.25-1.38*smooth(x,3,5.9)),0,1);
      const ray=Math.atan2(x-2.07,.39-z);
      const ribs=Math.pow(Math.cos((ray-.068)*8.38),8);
      const camber=.118*Math.sin(chord*Math.PI) + ribs*.037*smooth(chord,0,.37);
      p.setY(i,y+wing*span*camber);
      // Clear a small leg well beside the back of the saddle.
      p.setZ(i,z-.134*wing*(1-smooth(x,.36,.82))*smooth(z,-.15,.32));
      folded[3*i+2]=wing*span*Math.max(0,.31-z)*.42;
    }
  }
  geo.setAttribute('region',new THREE.Uint8BufferAttribute(parts,4,true));
  geo.morphAttributes.position=[new THREE.BufferAttribute(folded,3)];
  geo.morphTargetsRelative=true;
  mesh.geometry=geo;
  mesh.updateMorphTargets();
}

// A tile of offset scales with individual widths, ridges and specular response.
// All relief is mip-filtered, including the tiny scales seen against the sun.
function skinTile() {
  const random=mulberry(107), pixels=new Uint8Array(256*256*4);
  const cells=Array.from({length:256},()=>[random()*.22-.11,random()*.2-.1,.93+random()*.19,random()]);
  for(let j=0;j<256;j++) for(let i=0;i<256;i++) {
    const k=(j*256+i)*4, row=j>>4, u=(i+(row%2)*8)%256;
    const [dx,dy,w,pale]=cells[row*16+(u>>4)];
    const x=(u%16-7.5)/8+dx, y=(j%16-7.5)/8+dy;
    const dome=Math.sqrt(Math.max(0,1-x*x*w*(1+y*.23)-y*y));
    pixels[k]=48+154*dome+9*random();
    pixels[k+1]=192-dome*(30+pale*28); pixels[k+2]=pale*160+85*dome; pixels[k+3]=255;
  }
  const tex=new THREE.DataTexture(pixels,256,256);
  tex.wrapS=tex.wrapT=THREE.RepeatWrapping;
  tex.repeat.set(14,16);
  tex.generateMipmaps=true;
  tex.minFilter=THREE.LinearMipmapLinearFilter; tex.magFilter=THREE.LinearFilter;
  tex.anisotropy=4; tex.needsUpdate=true;
  return tex;
}

export function dragonMaterials(wet:THREE.IUniform<number>) {
  const tile=skinTile();
  const scales=new THREE.MeshPhysicalMaterial({
    name:'scales', side:THREE.DoubleSide, color:0x1d2433,
    bumpMap:tile, bumpScale:.0024, roughnessMap:tile, roughness:.92,
    metalness:0, clearcoat:.23, clearcoatRoughness:.43, envMapIntensity:1.13,
    sheen:.64, sheenColor:0x364968, sheenRoughness:.56,
  });
  scales.onBeforeCompile=sh=>{
    sh.uniforms.uWet=wet;
    sh.vertexShader=sh.vertexShader.replace('#include <common>',`#include <common>
      attribute vec4 region;
      varying vec4 vRegion;
      varying vec3 vBind;`)
      .replace('#include <begin_vertex>',`#include <begin_vertex>
        vBind=position; vRegion=region;`);
    sh.fragmentShader=sh.fragmentShader.replace('#include <common>',`#include <common>
      varying vec3 vBind;
      varying vec4 vRegion;
      uniform float uWet;`)
      .replace('#include <color_fragment>', /* glsl */ `#include <color_fragment>
        float xw=abs(vBind.x), zf=vBind.z;
        float wing=vRegion.x;
        float skinNoise=texture2D(roughnessMap,vRoughnessMapUv).b;
        float back=smoothstep(.57,1.11,vBind.y);
        float web=wing*smoothstep(.33,.83,xw)*(1.-smoothstep(.23,.35,zf));
        float thin=max(web,vRegion.y*.6);
        // Radial tendons meet at the wrist. Keep them at least a pixel wide,
        // and fade out the high frequencies at the vanishing point.
        vec2 fan=vec2(xw-2.07,.395-zf);
        float rho=length(fan);
        float phi=(atan(fan.x,max(.0001,fan.y))-.068)*8.38;
        float ribs=abs(sin(phi));
        float aa=min(.39,fwidth(ribs));
        float spar=(1.-smoothstep(.02,.155+aa,ribs))*smoothstep(.24,1.,rho);
        spar*=smoothstep(-.52,.04,fan.x+fan.y*.83)*(1.-aa*1.5);
        float fibres=sin(8.*phi+rho*4.)*.5+.5;
        float pleat=pow(ribs, .62);
        vec3 membrane=mix(vec3(.014,.019,.037),vec3(.041,.053,.092),pleat);
        membrane*=.9+.12*skinNoise+.06*fibres*(1.-aa*2.);
        membrane=mix(membrane,vec3(.009,.013,.023),spar*.86);
        float mottled=.5+.5*sin(9.*zf+1.6*sin(xw*4.3)+vBind.y*15.);
        diffuseColor.rgb*=mix(vec3(.83,.82,.89),vec3(1.3,1.51,1.73),back);
        diffuseColor.rgb*=.76+.29*skinNoise+.18*mottled;
        diffuseColor.rgb=mix(diffuseColor.rgb,membrane,web);
        diffuseColor.rgb=mix(diffuseColor.rgb,vec3(.49,.415,.30),vRegion.z);
        diffuseColor.rgb=mix(diffuseColor.rgb,vec3(.22,.036,.046),vRegion.w);
        diffuseColor.rgb*=1.-.17*uWet;`)
      .replace('#include <roughnessmap_fragment>',`#include <roughnessmap_fragment>
        roughnessFactor=mix(roughnessFactor,.59+.14*pleat-.13*spar,web);
        roughnessFactor=mix(roughnessFactor,.31,uWet*.84);`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        normal=normalize(mix(normal,nonPerturbedNormal,max(wing,vRegion.y)*.93));
        // Differentiate the curved sail itself, then soften it with the skinned normal.
        vec3 planeN=cross(dFdx(vViewPosition),dFdy(vViewPosition));
        planeN*=inversesqrt(max(1.e-20,dot(planeN,planeN)));
        normal=normalize(mix(normal,planeN*sign(dot(planeN,normal)),web*.29));`)
      .replace('#include <emissivemap_fragment>',`#include <emissivemap_fragment>
        float edge=pow(1.-clamp(dot(normal,normalize(vViewPosition)),0.,1.),3.);
        totalEmissiveRadiance+=vec3(.022,.044,.072)*edge*(.46+.54*back);
        float glow=pow(max(0.,dot(normalize(vViewPosition),-directionalLights[0].direction)),2.);
        totalEmissiveRadiance+=thin*(1.-spar*.86)*(.31+.69*pleat)*
          (vec3(.008,.011,.018)+vec3(.104,.043,.035)*glow);`);
  };
  fallbackSteps(scales,1,(mat,step)=>{if(step) mat.onBeforeCompile=()=>{};});

  const leather=new THREE.MeshStandardMaterial({name:'tack',color:0x58351f,roughness:.68,metalness:.055,side:THREE.DoubleSide});
  leather.onBeforeCompile=sh=>{
    sh.vertexShader=sh.vertexShader.replace('#include <common>','#include <common>\nvarying vec3 vHarness;')
      .replace('#include <begin_vertex>','#include <begin_vertex>\nvHarness=position;');
    sh.fragmentShader=sh.fragmentShader.replace('#include <common>','#include <common>\nvarying vec3 vHarness;')
      .replace('#include <color_fragment>',`#include <color_fragment>
        float cloth=(1.-smoothstep(-4.02,-3.76,vHarness.z))*smoothstep(.09,.21,abs(vHarness.x));
        float seam=abs(fract((vHarness.z+vHarness.x*.42)*4.)-.5);
        float trim=1.-smoothstep(.018,.039+min(.1,fwidth(seam)),seam);
        vec3 fin=mix(vec3(.34,.036,.019),vec3(.61,.082,.041),smoothstep(.1,.76,abs(vHarness.x)));
        fin*=1.-trim*.53;
        float leatherGrain=sin(vHarness.y*116.+vHarness.x*18.)*sin(vHarness.z*151.);
        diffuseColor.rgb=mix(diffuseColor.rgb*(1.+.066*leatherGrain),fin,cloth);`);
  };
  return {scales,leather};
}
