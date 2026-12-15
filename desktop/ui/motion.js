'use strict';

// CSS owns timing and reversible states. Use WAAPI only for measured travel
// and changes of content, never for the lifetime of a dialog or a request.
const motion=(()=>{
  const reduce=matchMedia('(prefers-reduced-motion: reduce)');
  const styles=getComputedStyle(document.documentElement);
  const durations=Object.fromEntries(['feedback','reveal','travel'].map(name=>[name,parseFloat(styles.getPropertyValue('--'+name))]));
  const ease=styles.getPropertyValue('--arrive');
  const running=new Map();
  function play(el,from,speed='feedback') {
    running.get(el)?.cancel();
    if(reduce.matches || document.hidden || !el.animate || !el.isConnected) return;
    const animation=el.animate([from,{}],{duration:durations[speed],easing:ease});
    running.set(el,animation);
    animation.onfinish=animation.oncancel=()=>{
      if(running.get(el)===animation) running.delete(el);
    };
  }
  function settle() {
    for(const animation of running.values()) animation.cancel();
    running.clear();
  }
  reduce.addEventListener('change',settle);
  document.addEventListener('visibilitychange',settle);

  function change(el) {
    if(!el.hidden && !running.has(el)) play(el,{opacity:.55});
  }
  function reveal(el) {
    el.scrollIntoView({block:'nearest',behavior:reduce.matches?'auto':'smooth'});
  }
  function navigate(main,direction) {
    const horizontal=matchMedia('(max-width:720px)').matches;
    // Keep the current visual position when an arrow key or click redirects
    // navigation before the previous page has settled.
    const current=running.has(main) && getComputedStyle(main);
    play(main,current?{opacity:current.opacity,transform:current.transform}:{
      opacity:.68,transform:'translate'+(horizontal?'X':'Y')+'('+direction*5+'px)'
    },'reveal');
  }
  // Commit the new grid once. Move only the viewport, keeping the list and
  // the sidebar's icon column at their final sizes throughout the transition.
  function shift(main,previousLeft) {
    running.get(main)?.cancel();
    if(reduce.matches) return;
    const dx=previousLeft-main.getBoundingClientRect().left;
    if(dx) play(main,{transform:'translateX('+dx+'px)'},'travel');
  }
  function text(el,value) {
    const next=String(value??'');
    if(el.textContent===next) return;
    const previous=el.textContent;
    el.textContent=next;
    if(next && previous) change(el);
  }
  function message(el,value) {
    const hidden=!value;
    if(el.hidden!==hidden) el.hidden=hidden;
    text(el,value);
    if(!hidden && el.closest('dialog[open]')) el.scrollIntoView({block:'nearest'});
  }

  // Read the moving highlight, not the former target. A third click can
  // redirect it mid-flight. Resizing and wrapping always snap to live bounds.
  const tracks=new WeakMap();
  function select(container,animate=true) {
    const target=container.querySelector('[aria-current], [aria-pressed=true], input:checked')?.closest('label,button');
    if(!target || !target.offsetWidth) return;
    let bar=tracks.get(container);
    if(!bar) {
      bar=document.createElement('span');
      bar.className='selection';
      bar.setAttribute('aria-hidden','true');
      container.classList.add('tracked');
      container.prepend(bar);
      tracks.set(container,bar);
      resize.observe(container);
      animate=false;
    }
    const {offsetTop:top,offsetLeft:left,offsetWidth:width,offsetHeight:height}=target;
    if(animate && bar.offsetTop===top && bar.offsetLeft===left && bar.offsetWidth===width && bar.offsetHeight===height) return;
    const old=animate && !reduce.matches && bar.getBoundingClientRect();
    running.get(bar)?.cancel();
    Object.assign(bar.style,{top:top+'px',left:left+'px',width:width+'px',height:height+'px'});
    if(old && old.width) {
      const bounds=container.getBoundingClientRect();
      const dx=old.left-bounds.left-left,dy=old.top-bounds.top-top;
      if(dx || dy || old.width!==width) {
        play(bar,{transform:'translate('+dx+'px,'+dy+'px) scaleX('+old.width/width+')'},'travel');
      }
    }
  }
  const resize=new ResizeObserver(entries=>{
    for(const {target} of entries) select(target,false);
  });
  for(const group of document.querySelectorAll('nav,#pluginTools .filters')) resize.observe(group);

  const confirmations=new WeakMap();
  function confirm(btn) {
    const use=btn.querySelector('use');
    if(!use) return;
    clearTimeout(confirmations.get(btn));
    const reset=()=>{
      btn.classList.remove('confirmed');
      use.setAttribute('href','#duplicate');
      change(use.parentNode);
    };
    btn.classList.add('confirmed');
    use.setAttribute('href','#check');
    play(use.parentNode,{opacity:.4,transform:'scale(.78)'});
    confirmations.set(btn,setTimeout(reset,1450));
  }
  // When a new step or validation error recenters a dialog, soften the
  // change of position without animating its height or fighting a resize.
  const sizes=new WeakMap(), exits=new WeakMap();
  const dialogs=new ResizeObserver(entries=>{
    for(const {target,contentRect} of entries) {
      const last=sizes.get(target);
      sizes.set(target,{height:contentRect.height,width:innerWidth,viewport:innerHeight});
      if(!target.open || !last || last.width!==innerWidth || last.viewport!==innerHeight) continue;
      const shift=Math.max(-18,Math.min(18,(contentRect.height-last.height)/2));
      if(Math.abs(shift)>1) play(target,{translate:'0 '+shift+'px'},'reveal');
    }
  });
  function open(dialog) {
    document.getElementById('toast').hidden=true;
    clearTimeout(exits.get(dialog));
    dialog.inert=false;
    dialog.classList.remove('leaving');
    if(dialog.open) change(dialog.firstElementChild);
    else {
      dialog.showModal();
      dialogs.observe(dialog);
    }
    dialog.scrollTop=0;
  }
  function close(dialog) {
    if(!dialog.open) return;
    dialogs.unobserve(dialog);
    sizes.delete(dialog);
    dialog.close();
    // WebKit versions without discrete top-layer transitions need a brief
    // non-interactive exit in normal stacking order. Never copy form fields.
    if(!reduce.matches && !CSS.supports('overlay:auto')) {
      dialog.classList.add('leaving');
      dialog.inert=true;
      exits.set(dialog,setTimeout(()=>{
        dialog.classList.remove('leaving');
        dialog.inert=false;
      },durations.feedback));
    }
  }
  for(const dialog of document.querySelectorAll('dialog:has(form[method=dialog])')) {
    dialog.addEventListener('cancel',event=>{event.preventDefault();close(dialog);});
    dialog.addEventListener('submit',event=>{event.preventDefault();close(dialog);});
  }
  return {select,change,reveal,text,message,open,close,confirm,navigate,shift};
})();
