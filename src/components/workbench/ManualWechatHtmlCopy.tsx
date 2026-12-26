import {useEffect,useState} from 'react';
import {canonical} from '@/lib/workbench/idempotency-canonical';
import {sha256} from '@/lib/vendor/x-editor/types';
import type {WBRecord} from './api';

/** Copy only the actual HTML saved at task creation, after checking both bindings. */
export function ManualWechatHtmlCopy({task,notify}:{task:WBRecord;notify:(message:string)=>void}){
 const [check,setCheck]=useState<{task:WBRecord;status:'checking'|'valid'|'invalid'|'missing'}>({task,status:'checking'});
 useEffect(()=>{
  let live=true;setCheck({task,status:'checking'});
  void (async()=>{
   const snapshot=task.data.snapshot,html=task.data.manualWechatHtml,guard=task.data.wechatFormatGuard;
   if(typeof html!=='string'){if(live)setCheck({task,status:'missing'});return;}
   try{
    if(!html||!snapshot||typeof snapshot!=='object'||Array.isArray(snapshot)||snapshot.platform!=='wechat'||typeof snapshot.body!=='string'||typeof task.data.snapshotHash!=='string'||!guard||typeof guard!=='object'||Array.isArray(guard)||guard.version!=='wechat-html-sha256-v1'||typeof guard.hash!=='string')throw Error('invalid');
    const [sourceHash,htmlHash]=await Promise.all([sha256(canonical(snapshot)),sha256(canonical({html,posts:null,platform:'wechat'}))]);
    if(sourceHash!==task.data.snapshotHash||htmlHash!==guard.hash)throw Error('mismatch');
    if(live)setCheck({task,status:'valid'});
   }catch{if(live)setCheck({task,status:'invalid'});}
  })();return()=>{live=false;};
 },[task]);
 const status=check.task===task?check.status:'checking';
 async function copy(){
  if(status!=='valid')return;
  const html=task.data.manualWechatHtml as string,body=task.data.snapshot.body as string;
  try{
   if(navigator.clipboard?.write&&typeof ClipboardItem!=='undefined'){
    await navigator.clipboard.write([new ClipboardItem({'text/html':new Blob([html],{type:'text/html'}),'text/plain':new Blob([body],{type:'text/plain'})})]);
    notify('已复制冻结的公众号排版；私有图片不能直接粘贴，需在公众号重新上传，外链图片也需核对。');
   }else if(navigator.clipboard?.writeText){await navigator.clipboard.writeText(html);notify('当前浏览器只能复制 HTML 源码，请使用支持富文本复制的浏览器粘贴排版。');}
   else throw Error('clipboard unavailable');
  }catch{notify('复制失败，请检查浏览器剪贴板权限。');}
 }
 return <div><button type="button" className="wb-button" disabled={status!=='valid'} onClick={()=>void copy()}>复制冻结公众号 HTML</button><p className="wb-muted" role="status">{status==='checking'?'正在校验冻结排版…':status==='valid'?'排版 HTML 已按创建待办时的快照及摘要校验，图片内容未冻结。私有图片地址需要登录工作台，无法保证直接粘贴到公众号，请在公众号重新上传；外链图片内容可能变化，发布前请核对。':status==='missing'?'历史待办未保存排版 HTML，无法还原当时的排版；请核对并保存稿件新修订后，再创建新待办。':'冻结排版或快照校验失败，无法复制，请重新核对。'}</p></div>;
}
