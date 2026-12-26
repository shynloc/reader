import {useEffect} from 'react';

// This layer owns feedback only; native actions, text and success state stay intact.
export default function useButtonFeedback(rootRef,enabled){
  useEffect(()=>{
    const root=rootRef.current;
    if(!enabled||!root)return;
    const media=matchMedia('(prefers-reduced-motion: reduce)'),active=new Set(),hosts=new Map();
    let keyboardUntil=new WeakMap(),spaceControl=null,pointerPress=null,pointerExpiry=0;
    let hover=null,pendingHover=null,hoverFrame=0,disposed=false;
    const variables=['--reader-pointer-x','--reader-pointer-y','--reader-tilt-x','--reader-tilt-y'];
    const rawControl=target=>target instanceof Element?target.closest('button,a.primary'):null;
    const validControl=control=>!!control&&root.contains(control)&&!control.matches(':disabled,[aria-disabled="true"]')&&!control.closest('[inert],[hidden]');
    const findControl=target=>{const control=rawControl(target);return validControl(control)?control:null;};
    function visibleRect(control){
      if(document.hidden||!validControl(control)||!control.getClientRects().length)return null;
      const rect=control.getBoundingClientRect(),style=getComputedStyle(control);
      if(!rect.width||!rect.height||rect.bottom<=0||rect.right<=0||rect.top>=innerHeight||rect.left>=innerWidth||style.visibility==='hidden'||style.visibility==='collapse'||style.display==='none'||Number(style.opacity)===0)return null;
      if(typeof control.checkVisibility==='function'&&!control.checkVisibility({opacityProperty:true,visibilityProperty:true}))return null;
      return rect;
    }
    function acquireHost(control){
      let host=hosts.get(control);
      if(!host){
        const addPosition=getComputedStyle(control).position==='static'&&!control.classList.contains('reader-feedback-host');
        host={count:0,addPosition};hosts.set(control,host);
        if(addPosition)control.classList.add('reader-feedback-host');
      }
      host.count++;let released=false;
      return()=>{if(released)return;released=true;host.count--;if(!host.count){if(host.addPosition)control.classList.remove('reader-feedback-host');hosts.delete(control);}};
    }
    function clearPointerPress(){clearTimeout(pointerExpiry);pointerExpiry=0;pointerPress=null;}
    function clearHover(){
      if(hoverFrame)cancelAnimationFrame(hoverFrame);hoverFrame=0;pendingHover=null;
      if(!hover)return;const previous=hover;hover=null;previous.light.remove();
      if(!previous.hadClass)previous.control.classList.remove('reader-hover-host');
      if(previous.attribute===null)previous.control.removeAttribute('data-reader-hover');else previous.control.setAttribute('data-reader-hover',previous.attribute);
      for(const [name,value,priority]of previous.styles){if(value)previous.control.style.setProperty(name,value,priority);else previous.control.style.removeProperty(name);}
      previous.release();
    }
    function clearPulses(control){for(const entry of [...active])if(!control||entry.control===control)entry.remove();}
    function clearAll(){clearHover();clearPulses();clearPointerPress();spaceControl=null;keyboardUntil=new WeakMap();}
    function pulse(control,origin){
      if(disposed||media.matches)return false;const rect=visibleRect(control);if(!rect)return false;
      while(active.size>=2)active.values().next().value.remove();
      const width=control.clientWidth,height=control.clientHeight;
      const x=origin?Math.max(0,Math.min(width,(origin.x-rect.left)*width/rect.width)):width/2;
      const y=origin?Math.max(0,Math.min(height,(origin.y-rect.top)*height/rect.height)):height/2;
      const size=Math.hypot(Math.max(x,width-x),Math.max(y,height-y))*2,release=acquireHost(control);
      const clip=document.createElement('span'),ring=document.createElement('span');
      clip.className='reader-feedback-clip';clip.setAttribute('aria-hidden','true');
      ring.className='reader-button-ring';ring.dataset.readerFeedback=origin?'pointer':'keyboard';
      Object.assign(ring.style,{left:x+'px',top:y+'px',width:size+'px',height:size+'px'});
      clip.appendChild(ring);control.appendChild(clip);
      const entry={control,animation:null,removed:false,remove(){
        if(entry.removed)return;entry.removed=true;active.delete(entry);entry.animation?.cancel();clip.remove();release();
      }};
      active.add(entry);
      try{
        entry.animation=ring.animate([
          {transform:'translate(-50%,-50%) scale(.04)',opacity:0},
          {transform:'translate(-50%,-50%) scale(.23)',opacity:.8,offset:.17},
          {transform:'translate(-50%,-50%) scale(1)',opacity:0}
        ],{duration:520,easing:'cubic-bezier(.16,.72,.28,1)',fill:'forwards'});
        entry.animation.finished.then(()=>entry.remove(),()=>entry.remove());return true;
      }catch{entry.remove();return false;}
    }
    function applyHover(){
      hoverFrame=0;const next=pendingHover;pendingHover=null;
      if(!next||disposed||media.matches){clearHover();return;}
      const rect=visibleRect(next.control);
      if(!rect||next.control.matches('.article-open')||rect.width>420||rect.height>88||rect.width*rect.height>30000){clearHover();return;}
      if(hover?.control!==next.control){
        clearHover();const control=next.control,release=acquireHost(control),light=document.createElement('span');
        light.className='reader-hover-light';light.setAttribute('aria-hidden','true');
        hover={control,light,release,hadClass:control.classList.contains('reader-hover-host'),attribute:control.getAttribute('data-reader-hover'),styles:variables.map(name=>[name,control.style.getPropertyValue(name),control.style.getPropertyPriority(name)])};
        control.classList.add('reader-hover-host');control.setAttribute('data-reader-hover','true');control.appendChild(light);
      }
      const x=Math.max(0,Math.min(1,(next.x-rect.left)/rect.width)),y=Math.max(0,Math.min(1,(next.y-rect.top)/rect.height));
      const tilt=next.control.matches('.primary,.add-button,.icon-button,.wb-button')&&!next.control.matches('.nav-item');
      next.control.style.setProperty('--reader-pointer-x',(x*100).toFixed(2)+'%');next.control.style.setProperty('--reader-pointer-y',(y*100).toFixed(2)+'%');
      next.control.style.setProperty('--reader-tilt-x',(tilt?(0.5-y)*6:0).toFixed(2)+'deg');next.control.style.setProperty('--reader-tilt-y',(tilt?(x-0.5)*6:0).toFixed(2)+'deg');
    }
    const move=event=>{
      if(document.hidden||media.matches||event.pointerType==='touch'){clearHover();return;}
      const control=findControl(event.target);if(!control||control.matches('.article-open')){clearHover();return;}
      pendingHover={control,x:event.clientX,y:event.clientY};if(!hoverFrame)hoverFrame=requestAnimationFrame(applyHover);
    };
    const pointerdown=event=>{
      if(event.button!==0||event.isPrimary===false||media.matches)return;
      const control=findControl(event.target);if(!control)return;
      if(pulse(control,{x:event.clientX,y:event.clientY})){clearPointerPress();pointerPress={control,pointerId:event.pointerId,expires:Infinity};}
    };
    const pointerup=event=>{
      if(!pointerPress||event.pointerId!==pointerPress.pointerId)return;
      const press=pointerPress;press.expires=Date.now()+800;
      clearTimeout(pointerExpiry);pointerExpiry=setTimeout(()=>{if(pointerPress===press)pointerPress=null;pointerExpiry=0;},800);
    };
    const click=event=>{
      if(event.button!==0||media.matches)return;const control=findControl(event.target);if(!control)return;
      if(event.detail===0&&Date.now()<(keyboardUntil.get(control)||0))return;
      if(event.detail>0&&pointerPress?.control===control&&Date.now()<=pointerPress.expires){clearPointerPress();return;}
      pulse(control,event.detail>0?{x:event.clientX,y:event.clientY}:null);
    };
    const keydown=event=>{
      const isSpace=event.key===' '||event.key==='Spacebar';
      if(event.key!=='Enter'&&!isSpace)return;
      if(event.altKey||event.ctrlKey||event.metaKey){if(isSpace)spaceControl=null;return;}
      const control=findControl(event.target);if(!control)return;
      const button=control.tagName==='BUTTON',link=control.tagName==='A'&&control.hasAttribute('href');
      if(event.key==='Enter'&&(button||link)){keyboardUntil.set(control,Date.now()+1200);if(!event.repeat)pulse(control,null);}
      else if(isSpace&&button&&!event.repeat)spaceControl=control;
    };
    const keyup=event=>{
      const control=findControl(event.target);
      if(event.key==='Enter'){if(control)keyboardUntil.set(control,Date.now()+200);return;}
      if(event.key!==' '&&event.key!=='Spacebar')return;
      const pressed=spaceControl;spaceControl=null;
      if(control&&control===pressed&&control.tagName==='BUTTON'&&!event.altKey&&!event.ctrlKey&&!event.metaKey){keyboardUntil.set(control,Date.now()+200);pulse(control,null);}
    };
    const out=event=>{
      const control=rawControl(event.target),related=event.relatedTarget;
      if(!control||related instanceof Node&&control.contains(related))return;
      if(hover?.control===control||pendingHover?.control===control)clearHover();
      clearPulses(control);if(pointerPress?.control===control)clearPointerPress();
    };
    const cancel=()=>clearAll(),visibility=()=>{if(document.hidden)clearAll();},motionChanged=()=>{if(media.matches)clearAll();};
    const attributes=new MutationObserver(()=>{
      if(hover&&!validControl(hover.control)||pendingHover&&!validControl(pendingHover.control))clearHover();
      for(const entry of [...active])if(!validControl(entry.control))entry.remove();
      if(pointerPress&&!validControl(pointerPress.control))clearPointerPress();
      if(spaceControl&&!validControl(spaceControl))spaceControl=null;
    });
    attributes.observe(root,{attributes:true,subtree:true,attributeFilter:['disabled','aria-disabled','inert','hidden']});
    root.addEventListener('pointermove',move,{capture:true,passive:true});root.addEventListener('pointerdown',pointerdown,true);root.addEventListener('pointerout',out,true);
    root.addEventListener('pointerleave',cancel);root.addEventListener('pointercancel',cancel,true);root.addEventListener('click',click,true);root.addEventListener('keydown',keydown,true);root.addEventListener('keyup',keyup,true);
    window.addEventListener('pointerup',pointerup,true);window.addEventListener('blur',cancel);document.addEventListener('visibilitychange',visibility);media.addEventListener('change',motionChanged);
    return()=>{
      disposed=true;attributes.disconnect();root.removeEventListener('pointermove',move,true);root.removeEventListener('pointerdown',pointerdown,true);root.removeEventListener('pointerout',out,true);
      root.removeEventListener('pointerleave',cancel);root.removeEventListener('pointercancel',cancel,true);root.removeEventListener('click',click,true);root.removeEventListener('keydown',keydown,true);root.removeEventListener('keyup',keyup,true);
      window.removeEventListener('pointerup',pointerup,true);window.removeEventListener('blur',cancel);document.removeEventListener('visibilitychange',visibility);media.removeEventListener('change',motionChanged);clearAll();
    };
  },[rootRef,enabled]);
}
