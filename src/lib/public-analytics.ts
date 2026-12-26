import {isValidDate} from './dates';

const publicPages=new Set(['/','/daily','/history','/status','/about','/rss.xml']);
const privateRootKeys=new Set(['page','id','tab','debug','theme','mode','selection']);
/** Shared by the client beacon and server writes. Only public reading identity survives. */
export function publicAnalyticsPath(input:unknown):string|null{
  if(typeof input!=='string'||input.length>4000||!input.startsWith('/')||input.startsWith('//')||/[\r\n\\]/.test(input))return null;
  let url:URL;try{url=new URL(input,'https://reader.invalid');}catch{return null;}
  if(!publicPages.has(url.pathname))return null;
  if(url.pathname==='/'&&[...url.searchParams.keys()].some(key=>privateRootKeys.has(key)))return null;
  const topic=url.searchParams.get('topic'),date=url.searchParams.get('date');
  if(topic!==null&&(topic.length>80||!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(topic)))return null;
  if(date!==null&&!isValidDate(date))return null;
  const query=new URLSearchParams();
  const reading=['/','/daily','/history'].includes(url.pathname);
  if(reading&&topic!==null)query.set('topic',topic);if(reading&&date!==null)query.set('date',date);
  const hash=reading&&/^#item-[1-9]\d{0,9}$/.test(url.hash)&&Number(url.hash.slice(6))<=2_147_483_647?url.hash:'';
  const path=url.pathname==='/'&&(query.size||hash)?'/daily':url.pathname;
  return path+(query.size?'?'+query.toString():'')+hash;
}

/** Origin is sufficient for attribution. Never persist a previous private URL or its query. */
export function analyticsReferrerOrigin(input:unknown){
  if(typeof input!=='string'||input.length>4000)return '';
  try{const url=new URL(input);return ['http:','https:'].includes(url.protocol)&&!url.username&&!url.password?url.origin:'';}catch{return '';}
}
