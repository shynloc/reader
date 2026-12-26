import DOMPurify from 'isomorphic-dompurify';
export type WechatMediaRef={reference:string;kind:'thumb'|'content';id:string};
function pathname(reference:string){try{return /^https?:\/\//i.test(reference)||reference.startsWith('/')?new URL(reference,'https://local.invalid').pathname:'';}catch{return '';}}
function decodedPath(reference:string){const path=pathname(reference);if(!path||/%(?:2f|5c)/i.test(path))return '';try{return decodeURIComponent(path);}catch{return '';}}
export function identifyPrivateAsset(reference:string,appOrigin?:string){
  if(/^asset-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(reference))return reference;
  if(reference.startsWith('asset:'))return /^asset:(asset-[0-9a-f-]+)$/i.exec(reference)?.[1]||'';
  if(/^https?:\/\//i.test(reference)){try{const url=new URL(reference);if(!appOrigin||url.origin!==new URL(appOrigin).origin)return '';}catch{return '';}}
  const path=decodedPath(reference);
  return /^\/api\/workbench\/assets\/(asset-[0-9a-f-]+)$/i.exec(path)?.[1]||'';
}
function mediaReferences(frozen:{platform:string;cover?:string},html:string){
  if(frozen.platform!=='wechat')return [];
  const refs:Array<{reference:string;kind:'thumb'|'content'}>=[],seen=new Set<string>();
  const add=(reference:string,kind:'thumb'|'content')=>{const key=kind+'\0'+reference;if(!seen.has(key)){seen.add(key);refs.push({reference,kind});}};
  if(frozen.cover)add(frozen.cover,'thumb');
  const tags=/<\/?[a-z][a-z0-9]*(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi;
  for(const match of html.matchAll(tags))if(/^<img(?:\s|>)/i.test(match[0])){
    const image=(DOMPurify.sanitize(match[0],{ALLOWED_TAGS:['img'],ALLOWED_ATTR:['src'],RETURN_DOM:true}) as Element).querySelector('img');const url=image?.getAttribute('src');if(url)add(url,'content');
  }
  return refs;
}
export function wechatAmbiguousMedia(frozen:{platform:string;cover?:string},html:string,appOrigin?:string){
  return mediaReferences(frozen,html).filter(({reference})=>{if(identifyPrivateAsset(reference,appOrigin))return false;const path=pathname(reference);if(!path)return false;let decoded='';try{decoded=decodeURIComponent(path);}catch{}return /^\/api\/workbench\/assets\//i.test(path)||/^\/api\/workbench\/assets\//i.test(decoded);});
}
export function wechatPrivateMedia(frozen:{platform:string;cover?:string},html:string,appOrigin?:string):WechatMediaRef[]{
  const compare=(a:string,b:string)=>a<b?-1:a>b?1:0;
  return mediaReferences(frozen,html).flatMap(({reference,kind})=>{const id=identifyPrivateAsset(reference,appOrigin);return id?[{reference,kind,id}]:[];}).sort((a,b)=>compare(a.kind,b.kind)||compare(a.reference,b.reference)||compare(a.id,b.id));
}
