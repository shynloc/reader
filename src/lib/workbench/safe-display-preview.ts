import DOMPurify from 'isomorphic-dompurify';
import {wechatContentPreserved} from '@/lib/platform-format';

export function wechatPreviewContentError(body:string,html:string,stage:'formatted'|'sanitized'){
 if(wechatContentPreserved(body,html))return '';
 return stage==='formatted'?'当前公众号模板无法完整保留正文内容，请检查源文本并调整后再预览。':'安全清洗无法完整保留公众号正文，请检查源文本后再预览或导出。';
}

/** A safe presentation/export boundary; task snapshots and their hashes use the unchanged formatter output. */
export function safeDisplayPreview(html:string,body:string,platform:string):{html:string;error:string}{
 if(!html)return {html:'',error:''};
 try{
  const formatError=platform==='wechat'?wechatPreviewContentError(body,html,'formatted'):'';if(formatError)return {html:'',error:formatError};
  const safe=DOMPurify.sanitize(html);
  const cleanError=platform==='wechat'?wechatPreviewContentError(body,safe,'sanitized'):'';if(cleanError)return {html:'',error:cleanError};
  return {html:safe,error:''};
 }catch{return {html:'',error:'预览内容无法安全显示，请检查正文及格式。'};}
}
