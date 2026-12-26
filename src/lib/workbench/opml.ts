export const OPML_MAX_BYTES=1024*1024;
export const OPML_MAX_FEEDS=500;
const MAX_OUTLINES=2000;
const MAX_DEPTH=20;
export type OpmlFeed={name:string;url:string;readingTopic:string};
export type OpmlEntry={index:number;name:string;url:string;readingTopic:string;error?:string};
export function sourceToOpmlFeed(data:Record<string,unknown>):OpmlFeed{return {name:String(data.name||''),url:String(data.url||''),readingTopic:String(data.readingTopic||data.topic||'')};}
export function normalizedFeedUrl(raw:unknown):string|null{
  if(typeof raw!=='string'||raw.trim().length>2048)return null;
  try{const value=new URL(raw.trim());return (value.protocol==='http:'||value.protocol==='https:')&&!value.username&&!value.password?value.href:null;}catch{return null;}
}
export function parseOpml(input:string,Parser:typeof DOMParser=DOMParser):OpmlEntry[]{
  if(new TextEncoder().encode(input).length>OPML_MAX_BYTES)throw new Error('文件超过 1 MB 限制。');
  if(/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(input))throw new Error('不支持包含 DTD 或实体声明的文件。');
  const doc=new Parser().parseFromString(input,'application/xml');
  if(doc.getElementsByTagName('parsererror').length||doc.documentElement?.localName.toLowerCase()!=='opml')throw new Error('OPML 格式无效，请检查 XML。');
  const body=Array.from(doc.documentElement.children).find(node=>node.localName.toLowerCase()==='body');
  if(!body)throw new Error('OPML 缺少 body。');
  const result:OpmlEntry[]=[];let outlines=0;
  const walk=(node:Element,path:string[],depth:number)=>{
    if(depth>MAX_DEPTH)throw new Error('文件分组层级超过 20 层。');
    for(const child of Array.from(node.children)){
      if(child.localName.toLowerCase()!=='outline')continue;
      if(++outlines>MAX_OUTLINES)throw new Error('文件项目超过 2000 条。');
      const attrs=Array.from(child.attributes),get=(name:string)=>attrs.find(a=>a.localName.toLowerCase()===name.toLowerCase())?.value||'';
      const hasFeedAttribute=attrs.some(a=>a.localName.toLowerCase()==='xmlurl')||['rss','atom'].includes(get('type').toLowerCase()),raw=get('xmlUrl').trim(),label=get('title')||get('text');
      if(hasFeedAttribute){
        if(result.length>=OPML_MAX_FEEDS)throw new Error('文件订阅超过 500 条。');
        const url=normalizedFeedUrl(raw),topic=path.join(' / '),name=label.trim()?label:(url?new URL(url).hostname:'');
        let error=!url?'地址无效，必须是不含账号密码的 HTTP(S) 地址。':!name||name.length>300?'订阅名称为空或超过 300 字。':topic.length>300?'分类路径超过 300 字。':undefined;
        result.push({index:result.length+1,name,url:url||raw,readingTopic:topic,...(error?{error}:{})});
      }
      const group=!hasFeedAttribute&&label?path.concat(label):path;walk(child,group,depth+1);
    }
  };
  walk(body,[],0);if(!result.length)throw new Error('文件中没有 RSS / Atom 订阅地址。');return result;
}
function escapeXml(input:string){
  for(const char of input){const code=char.codePointAt(0)!;if(!(code===9||code===10||code===13||(code>=0x20&&code<=0xd7ff)||(code>=0xe000&&code<=0xfffd)||(code>=0x10000&&code<=0x10ffff)))throw new Error('订阅包含 XML 不支持的字符，无法导出。');}
  return input.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&apos;').replace(/\t/g,'&#9;').replace(/\n/g,'&#10;').replace(/\r/g,'&#13;');
}
export function serializeOpml(items:OpmlFeed[]):string{
  if(items.length>OPML_MAX_FEEDS)throw new Error('订阅超过单次导出上限（500 条）。');
  const groups=new Map<string,OpmlFeed[]>();
  for(const item of items){if(!normalizedFeedUrl(item.url)||!item.name.trim()||item.name.length>300||item.readingTopic.length>300)throw new Error('订阅中存在无效地址或名称，请先修正后导出。');const list=groups.get(item.readingTopic)||[];list.push(item);groups.set(item.readingTopic,list);}
  const feed=(item:OpmlFeed)=>`<outline text="${escapeXml(item.name)}" title="${escapeXml(item.name)}" type="rss" xmlUrl="${escapeXml(item.url)}"/>`;
  const lines=[...groups].flatMap(([group,values])=>group?[`<outline text="${escapeXml(group)}">`,...values.map(feed),'</outline>']:values.map(feed));
  const output='<?xml version="1.0" encoding="UTF-8"?>\n<opml version="2.0"><head><title>Reader RSS 订阅</title></head><body>\n'+lines.join('\n')+'\n</body></opml>\n';
  if(new TextEncoder().encode(output).length>OPML_MAX_BYTES)throw new Error('订阅导出文件超过 1 MB 限制，无法完整导出。');
  return output;
}
