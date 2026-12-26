import type {WBRecord} from './api';
export type ArticleEditFields={title:string;url:string;source:string;readingTopic:string;summary:string;content:string;publishedAt:string};
export type ArticleEditDraft={base:WBRecord;values:ArticleEditFields;status:'editing'|'pending'|'unconfirmed'|'confirmed';attempt?:string};
// Per-page JavaScript memory only. Never persist private article content to disk.
const drafts=new Map<string,ArticleEditDraft>(),listeners=new Map<string,Set<()=>void>>();
const key=(owner:string,id:string)=>JSON.stringify([owner,id]);
export function getArticleEditDraft(owner:string,id:string){return drafts.get(key(owner,id));}
export function setArticleEditDraft(owner:string,id:string,value:ArticleEditDraft|undefined){const k=key(owner,id);if(value)drafts.set(k,value);else drafts.delete(k);for(const listener of listeners.get(k)||[])listener();}
export function subscribeArticleEditDraft(owner:string,id:string,listener:()=>void){const k=key(owner,id),group=listeners.get(k)||new Set<()=>void>();group.add(listener);listeners.set(k,group);return()=>{group.delete(listener);if(!group.size)listeners.delete(k);};}
