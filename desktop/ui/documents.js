// Recognize only the few Markdown constructs used in the bundled policy.
// All document content enters the DOM as plain text, including raw HTML.
function renderPolicy(text){
  const fragment=document.createDocumentFragment();
  let list;
  for(const line of text.split(/\r?\n/)){
    // The dialog header already names the policy.
    if(!line.trim()||line.startsWith('# ')){list=null;continue}
    const prefix=line.match(/^(?:##|-) /)?.[0]||'';
    const tag=({'## ':'h2','- ':'li'})[prefix]||'p';
    if(tag!=='li')list=null;
    else if(!list){list=element('ul','');fragment.append(list)}
    const block=element(tag,''),body=line.slice(prefix.length);
    let offset=0;
    for(const m of body.matchAll(/\*\*([^*]+)\*\*|`([^`]+)`/g)){
      block.append(body.slice(offset,m.index),m[1]?element('strong',m[1]):element('code',m[2]));
      offset=m.index+m[0].length;
    }
    block.append(body.slice(offset));
    (list||fragment).append(block);
  }
  return fragment;
}
let docRequest=0;
$('openDocs').onclick=async()=>{
  const request=++docRequest,body=$('docText');
  body.textContent='正在读取隐私政策…';
  body.setAttribute('aria-busy','true');
  motion.open($('documents'));
  body.scrollTop=0;
  try{
    const text=await call('ReadDocument','privacy');
    if(request===docRequest && $('documents').open){
      body.replaceChildren(renderPolicy(text));
      motion.change(body);
    }
  }catch{
    if(request===docRequest && $('documents').open) motion.text(body,'无法读取隐私政策，请检查安装包是否完整。');
  }finally{
    if(request===docRequest) body.removeAttribute('aria-busy');
  }
};
