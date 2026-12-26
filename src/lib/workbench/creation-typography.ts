import {normalizeWechatTypography,type WechatTypography} from '../wechat-typography';

export type TypographyHistory={typography?:WechatTypography|null};
const owns=(value:object,key:string)=>Object.prototype.hasOwnProperty.call(value,key);

/** A cleared setting needs an explicit null because record PATCH merges object fields. */
export function editorTypographyPatch(current:Record<string,unknown>,value:unknown):TypographyHistory{
  const typography=normalizeWechatTypography(value);
  return typography?{typography}:owns(current,'typography')?{typography:null}:{};
}
/** New snapshots record an explicit default; old snapshots without this key remain unknown. */
export function captureEditorTypography(current:Record<string,unknown>):Required<TypographyHistory>{return {typography:normalizeWechatTypography(current.typography)??null};}
export function historyTypographyFields(current:Record<string,unknown>):TypographyHistory{
  if(!owns(current,'typography'))return {};
  try{return captureEditorTypography(current);}catch{return {};}
}
export function editorVersionSignature(version:{title:string;body:string}&TypographyHistory){
  return JSON.stringify([version.title,version.body,owns(version,'typography')?normalizeWechatTypography(version.typography)??null:'unrecorded']);
}
export function restoredEditorTypography(version:TypographyHistory,current:WechatTypography|undefined){
  return owns(version,'typography')?normalizeWechatTypography(version.typography):current;
}
