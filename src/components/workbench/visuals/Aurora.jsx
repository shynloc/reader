import { useEffect, useRef } from 'react';
import * as THREE from 'three';
import fragmentShader from './aurora.frag?raw';
import particleVertex from './particles.vert?raw';
import particleFragment from './particles.frag?raw';
const vertexShader='varying vec2 vUv; void main(){vUv=uv;gl_Position=vec4(position.xy,0.,1.);}';
const random=()=>crypto.getRandomValues(new Uint32Array(1))[0]/4294967296;
const ease=x=>x*x*(3-2*x);
const names=['星核','涡环','双螺旋','星云','波面','云丘','能量带'];

export default function Aurora({speed,intensity,density=1,paused,regeneration,onState,onForm}){
  const host=useRef(null),options=useRef({}),wake=useRef(null);
  options.current={speed,intensity,density,paused,regeneration};
  useEffect(()=>{wake.current?.();},[speed,intensity,density,paused,regeneration]);
  useEffect(()=>{
    const mount=host.current,canvas=document.createElement('canvas');
    canvas.setAttribute('aria-hidden','true');mount.appendChild(canvas);
    const lightStyle=document.documentElement.style;
    const lightProperties=['--light-edge','--light-angle'].map(name=>({name,value:lightStyle.getPropertyValue(name),priority:lightStyle.getPropertyPriority(name),written:null}));
    const writeLight=(entry,value)=>{lightStyle.setProperty(entry.name,value);entry.written=value;};
    const maxCount=26000,seed=new Float32Array(maxCount*3);
    // Stable per-particle samples preserve identity during every morph.
    let rng=(random()*4294967296)>>>0;
    const sample=()=>{rng+=0x6D2B79F5;let n=rng;n=Math.imul(n^(n>>>15),n|1);n^=n+Math.imul(n^(n>>>7),n|61);return ((n^(n>>>14))>>>0)/4294967296;};
    for(let i=0;i<seed.length;i++)seed[i]=sample();
    const generate=kind=>{
      const data=new Float32Array(maxCount*3),jitter=.025+random()*.04;
      const variation=.8+random()*.35,twist=random()*Math.PI*2;
      for(let i=0;i<maxCount;i++){
        const k=i*3,u=seed[k],v=seed[k+1],w=seed[k+2],a=u*Math.PI*2,b=v*Math.PI*2;
        let x,y,z;
        if(kind===0){
          const h=2*v-1,r=.64+.24*Math.cbrt(w),s=Math.sqrt(1-h*h);
          x=Math.cos(a)*s*r;y=h*r;z=Math.sin(a)*s*r;
        }else if(kind===1){
          const r=.58+.21*Math.cos(b),tube=.16+.05*w;
          x=(r+tube*Math.cos(b*2))*Math.cos(a);y=(r+tube*Math.cos(b*2))*Math.sin(a);z=Math.sin(b)*.24;
        }else if(kind===2){
          const t=(u-.5)*2,angle=t*6.5+Math.floor(v*2)*Math.PI+twist;
          x=Math.cos(angle)*(.31+w*.09);y=t*.97;z=Math.sin(angle)*(.31+w*.09);
        }else if(kind===3){
          const r=Math.pow(v,.63),arm=Math.floor(w*4),angle=a*.14+r*5+arm*Math.PI*.5+twist;
          x=Math.cos(angle)*r;y=Math.sin(angle)*r*.77;z=(w-.5)*.38+Math.sin(r*8)*.08;
        }else if(kind===4){
          x=(u-.5)*2.2;y=(v-.5)*1.38;z=Math.sin(x*4+twist)*Math.cos(y*3)*.32+(w-.5)*.12;
        }else if(kind===5){
          const lobe=Math.floor(u*3),angle=lobe*Math.PI*2/3+twist;
          const r=Math.cbrt(w)*(.3+variation*.12),h=v*2-1,s=Math.sqrt(1-h*h);
          x=Math.cos(angle)*.43+Math.cos(a*3)*s*r;
          y=Math.sin(angle)*.34+h*r;
          z=Math.sin(a*3)*s*r+Math.sin(angle)*.15;
        }else{
          const t=(u-.5)*Math.PI*2,tube=(v-.5)*.26;
          x=(.62+.20*Math.cos(t*3+twist)+tube)*Math.cos(t*2);
          y=(.57+.14*Math.cos(t*3+twist)+tube)*Math.sin(t*2);
          z=Math.sin(t*3+twist)*.28+(w-.5)*.19;
        }
        data[k]=x*variation+(v-.5)*jitter;
        data[k+1]=y+(w-.5)*jitter;
        data[k+2]=z+(u-.5)*jitter;
      }
      return data;
    };
    const newWarp=()=>[1.5+random()*1.8,.07+random()*.10,random()*6.28,.35+random()*.45];
    let currentKind=Math.floor(random()*names.length),targetKind=(currentKind+1+Math.floor(random()*(names.length-1)))%names.length;
    let from=generate(currentKind),target=generate(targetKind),warpFrom=newWarp(),warpTarget=newWarp();
    let morph=0,morphDuration=8+random()*4,nextMorph=morphDuration+random()*1.5,elapsed=random()*150,transition=0;
    let renderer,material,geometry,pointsMaterial,pointsGeometry,scene,camera;
    let width=innerWidth,height=innerHeight,quality=1.15,frames=0,raf=0,disposed=false,dirty=true;
    let fallbackCanvas,fallbackCtx,contextLost=false,drawCount=maxCount;
    let last=performance.now(),sampleStart=last,sampleFrames=0,generation=options.current.regeneration;
    let lastPaused=false,lastIntensity=null,lastDensity=null,settled=false;
    const pointer={x:0,y:0,active:0},smooth={x:0,y:0,active:0};
    const impulse={x:0,y:0,at:-100};
    const report=value=>{if(!disposed)onState(value);};
    const reportForm=()=>{if(!disposed){onForm?.(names[currentKind]+' → '+names[targetKind]);mount.dataset.form=String(targetKind);}};
    reportForm();
    function resize(){
      width=innerWidth;height=innerHeight;dirty=true;
      if(renderer&&material){
        const ratio=Math.min(devicePixelRatio,quality);
        renderer.setPixelRatio(ratio);renderer.setSize(width,height,false);
        material.uniforms.uResolution.value.set(width,height);
        pointsMaterial?.uniforms.uResolution.value.set(width,height);
        if(pointsMaterial)pointsMaterial.uniforms.uRatio.value=ratio;
      }
      if(fallbackCanvas){fallbackCanvas.width=Math.round(width);fallbackCanvas.height=Math.round(height);}
      schedule();
    }
    function fallback(){
      if(fallbackCanvas)return;
      canvas.style.display='none';fallbackCanvas=document.createElement('canvas');
      fallbackCanvas.setAttribute('aria-hidden','true');mount.appendChild(fallbackCanvas);
      fallbackCtx=fallbackCanvas.getContext('2d');resize();
      report(fallbackCtx?'动态粒子云 · 兼容模式':'图形不可用');
    }
    try{
      renderer=new THREE.WebGLRenderer({canvas,antialias:false,alpha:false,powerPreference:'low-power'});
      renderer.outputColorSpace=THREE.LinearSRGBColorSpace;
      material=new THREE.ShaderMaterial({vertexShader,fragmentShader,uniforms:{
        uTime:{value:elapsed},uSeed:{value:random()*10},uIntensity:{value:intensity},
        uResolution:{value:new THREE.Vector2(width,height)},uPointer:{value:new THREE.Vector2()},
        uShape:{value:new THREE.Vector4(random(),random(),random(),random())}
      },depthTest:false,depthWrite:false});
      geometry=new THREE.PlaneGeometry(2,2);scene=new THREE.Scene();camera=new THREE.Camera();
      const backdrop=new THREE.Mesh(geometry,material);backdrop.renderOrder=0;scene.add(backdrop);
      pointsGeometry=new THREE.BufferGeometry();
      pointsGeometry.setAttribute('position',new THREE.BufferAttribute(from,3).setUsage(THREE.DynamicDrawUsage));
      pointsGeometry.setAttribute('aTarget',new THREE.BufferAttribute(target,3).setUsage(THREE.DynamicDrawUsage));
      pointsGeometry.setAttribute('aMeta',new THREE.BufferAttribute(seed,3));
      pointsMaterial=new THREE.ShaderMaterial({vertexShader:particleVertex,fragmentShader:particleFragment,uniforms:{
        uTime:{value:elapsed},uMorph:{value:0},uIntensity:{value:intensity},uDensity:{value:density},
        uRatio:{value:1},uResolution:{value:new THREE.Vector2(width,height)},uPointer:{value:new THREE.Vector2()},
        uWarp:{value:new THREE.Vector4(...warpFrom)},uCursor:{value:new THREE.Vector3()},uImpulse:{value:new THREE.Vector4(0,0,100,0)}
      },transparent:true,depthWrite:false,depthTest:false,blending:THREE.NormalBlending});
      const cloud=new THREE.Points(pointsGeometry,pointsMaterial);cloud.frustumCulled=false;cloud.renderOrder=1;scene.add(cloud);
      renderer.debug.onShaderError=()=>fallback();
      resize();renderer.render(scene,camera);if(!fallbackCanvas)report('实时粒子云');
    }catch{fallback();}
    function retarget(){
      const blend=ease(Math.min(morph,1));
      for(let k=0;k<from.length;k++)from[k]+= (target[k]-from[k])*blend;
      currentKind=targetKind;
      do{targetKind=Math.floor(random()*names.length);}while(targetKind===currentKind);
      target.set(generate(targetKind));morph=0;transition=0;settled=false;
      warpFrom=warpFrom.map((value,i)=>value+(warpTarget[i]-value)*blend);warpTarget=newWarp();
      morphDuration=8+random()*4;nextMorph=morphDuration+random()*1.5;
      if(pointsGeometry){
        pointsGeometry.attributes.position.needsUpdate=true;
        pointsGeometry.attributes.aTarget.needsUpdate=true;
      }
      reportForm();dirty=true;
    }
    function drawFallback(){
      if(!fallbackCtx)return;
      const ctx=fallbackCtx;ctx.fillStyle='#05070c';ctx.fillRect(0,0,width,height);
      const blend=ease(Math.min(morph,1)),scale=height*.43;
      // Clip the two spectra in screen space, including the compatibility path.
      for(let spectrum=0;spectrum<2;spectrum++){
      ctx.save();ctx.beginPath();ctx.rect(spectrum*width*.5,0,width*.5,height);ctx.clip();
      for(let i=0;i<drawCount;i++){
        const k=i*3,x=from[k]+(target[k]-from[k])*blend,y=from[k+1]+(target[k+1]-from[k+1])*blend,z=from[k+2]+(target[k+2]-from[k+2])*blend;
        const wobble=Math.sin(elapsed*.16+seed[k]*6.28)*.025;
        const flowX=Math.sin(y*2.5+elapsed*.24)*.05,flowY=Math.sin(z*3-elapsed*.21)*.05;
        ctx.fillStyle=seed[k+2]>.955?'#f5f2ea':spectrum?(seed[k+1]>.4?'#ff6a19':'#ef321d'):'#164bff';
        ctx.globalAlpha=Math.min(.85,(.28+seed[k+2]*.48)*options.current.intensity);
        const radius=(.55+seed[k+2]*1.05)*(1+z*.14);
        let px=width*.565+(x+wobble+flowX)*scale*1.55+smooth.x*width*.0325;
        let py=height*.41-(y+flowY)*scale-smooth.y*height*.0325;
        const dx=px-(pointer.x+.5)*width,dy=py-(.5-pointer.y)*height,distance=Math.hypot(dx,dy);
        const force=Math.exp(-Math.pow(distance/height,2)*96)*height*.017*smooth.active;
        px+=dx/Math.max(distance,12)*force;py+=dy/Math.max(distance,12)*force;
        ctx.beginPath();ctx.arc(px,py,radius,0,Math.PI*2);ctx.fill();
      }
      ctx.restore();
      }
      ctx.globalAlpha=1;
    }
    function schedule(){if(!disposed&&!raf&&!document.hidden)raf=requestAnimationFrame(frame);}
    function frame(now){
      raf=0;if(disposed||document.hidden)return;
      const dt=Math.max(0,Math.min((now-last)/1000,.05));last=now;
      const opt=options.current;
      if(generation!==opt.regeneration){generation=opt.regeneration;retarget();}
      if(lastPaused!==opt.paused){sampleStart=now;sampleFrames=0;dirty=true;}
      const changed=lastIntensity!==opt.intensity||lastDensity!==opt.density;
      lastPaused=opt.paused;lastIntensity=opt.intensity;lastDensity=opt.density;
      if(!opt.paused){
        elapsed+=dt*opt.speed;transition+=dt*opt.speed;morph=Math.min(transition/morphDuration,1);
        if(morph===1&&!settled){settled=true;onForm?.(names[targetKind]+' · 流场演化');}
        if(transition>nextMorph)retarget();
        const lag=1-Math.exp(-dt*2.2);smooth.x+=(pointer.x-smooth.x)*lag;smooth.y+=(pointer.y-smooth.y)*lag;smooth.active+=(pointer.active-smooth.active)*lag;
      }
      if(!opt.paused||dirty||changed){
        drawCount=Math.floor((fallbackCanvas?5500:maxCount)*Math.min(opt.density,1)*(width<700?.65:1)*(quality<1?.75:1));
        if(fallbackCanvas)drawFallback();
        else if(renderer&&!contextLost){
          material.uniforms.uTime.value=elapsed;material.uniforms.uIntensity.value=opt.intensity;
          material.uniforms.uPointer.value.set(smooth.x,smooth.y);
          pointsMaterial.uniforms.uTime.value=elapsed;pointsMaterial.uniforms.uMorph.value=morph;
          pointsMaterial.uniforms.uIntensity.value=opt.intensity;pointsMaterial.uniforms.uPointer.value.set(smooth.x,smooth.y);
          const blend=ease(morph);
          pointsMaterial.uniforms.uWarp.value.set(...warpFrom.map((value,i)=>value+(warpTarget[i]-value)*blend));
          pointsMaterial.uniforms.uCursor.value.set(pointer.x*2,pointer.y*2,smooth.active);
          pointsMaterial.uniforms.uImpulse.value.set(impulse.x,impulse.y,elapsed-impulse.at,1);
          pointsGeometry.setDrawRange(0,drawCount);renderer.render(scene,camera);
        }
        frames++;dirty=false;
        mount.dataset.frame=String(frames);mount.dataset.time=elapsed.toFixed(3);
        mount.dataset.morph=morph.toFixed(3);mount.dataset.particles=String(drawCount);
        if(frames%30===0){
          writeLight(lightProperties[0],(62+Math.sin(elapsed*.11)*12)+'%');
          writeLight(lightProperties[1],(125+Math.sin(elapsed*.06)*35)+'deg');
        }
        if(!opt.paused){
          sampleFrames++;
          if(now-sampleStart>4500){
            if(sampleFrames/((now-sampleStart)/1000)<34&&quality>.8){quality=.8;resize();}
            sampleFrames=0;sampleStart=now;
          }
        }
      }
      mount.dataset.scheduling=opt.paused?'idle':'running';
      if(!opt.paused)schedule();
    }
    const wakeScene=()=>{last=performance.now();dirty=true;schedule();};
    wake.current=wakeScene;
    const move=e=>{if(e.pointerType==='touch')return;pointer.x=e.clientX/width-.5;pointer.y=.5-e.clientY/height;pointer.active=1;};
    const reset=()=>{pointer.x=0;pointer.y=0;pointer.active=0;};
    const excite=e=>{
      if(options.current.paused||e.button!==0||!(e.target instanceof Element))return;
      const control=e.target.closest('button,a.primary');
      if(!control||control.matches(':disabled,[aria-disabled="true"]')||control.closest('[inert]'))return;
      impulse.x=e.clientX/width*2-1;impulse.y=1-e.clientY/height*2;impulse.at=elapsed;
    };
    const visibility=()=>{if(document.hidden){cancelAnimationFrame(raf);raf=0;}else{last=performance.now();sampleStart=last;sampleFrames=0;dirty=true;schedule();}};
    const lost=e=>{e.preventDefault();contextLost=true;fallback();};
    canvas.addEventListener('webglcontextlost',lost);
    addEventListener('pointermove',move,{passive:true});addEventListener('pointerdown',excite,{passive:true});addEventListener('blur',reset);addEventListener('resize',resize);
    document.addEventListener('pointerleave',reset);
    document.addEventListener('visibilitychange',visibility);schedule();
    return()=>{
      disposed=true;if(wake.current===wakeScene)wake.current=null;cancelAnimationFrame(raf);removeEventListener('pointermove',move);removeEventListener('pointerdown',excite);removeEventListener('blur',reset);removeEventListener('resize',resize);document.removeEventListener('pointerleave',reset);
      document.removeEventListener('visibilitychange',visibility);canvas.removeEventListener('webglcontextlost',lost);
      for(const entry of lightProperties)if(entry.written!==null&&lightStyle.getPropertyValue(entry.name)===entry.written&&!lightStyle.getPropertyPriority(entry.name)){
        if(entry.value)lightStyle.setProperty(entry.name,entry.value,entry.priority);else lightStyle.removeProperty(entry.name);
      }
      geometry?.dispose();material?.dispose();pointsGeometry?.dispose();pointsMaterial?.dispose();renderer?.dispose();canvas.remove();fallbackCanvas?.remove();
    };
  },[onState,onForm]);
  return <div className="aurora" ref={host} data-testid="aurora" aria-hidden="true"/>;
}
