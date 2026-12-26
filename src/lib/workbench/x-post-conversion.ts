import {marked} from 'marked';
import twitter from 'twitter-text';

// Conversion is opt-in: never change the body used by an existing publication.
// Keep unsupported raw content visible for review rather than silently losing it.
type Token = any;
const inline=(tokens:Token[]|undefined):string=>(tokens||[]).map(token=>{
  switch(token.type){
    case 'strong': case 'em': case 'del': return inline(token.tokens);
    case 'link': {const label=inline(token.tokens);return label===token.href?label:`${label} (${token.href})`;}
    case 'image': return token.raw+(token.raw.includes('](')?'':` (${token.href})`);
    case 'codespan': case 'text': case 'escape': return token.tokens?inline(token.tokens):token.text;
    case 'br': return '\n';
    default: return token.raw||token.text||'';
  }
}).join('');

function render(tokens:Token[],notes:Set<string>):string {
  const result:string[]=[];
  for(const token of tokens){
    switch(token.type){
      case 'space': break;
      case 'def': notes.add('参考链接定义已保留为文字，请核对是否需要。');result.push(`${token.tag}: ${token.href}`);break;
      case 'heading': case 'paragraph': case 'text': result.push(token.tokens?inline(token.tokens):token.text);break;
      case 'blockquote': result.push(render(token.tokens,notes));break;
      case 'list': result.push(token.items.map((item:Token)=>'• '+render(item.tokens,notes).trim()).join('\n'));break;
      case 'code': notes.add('代码块已转为文本，请检查缩进和格式。');result.push(token.text);break;
      case 'table': {
        notes.add('表格已展开为文字，请检查对应关系；需要原表格时请另行制作图片。');
        const headers=token.header.map((cell:Token)=>inline(cell.tokens));
        result.push(token.rows.length?token.rows.map((row:Token[])=>row.map((cell:Token,i:number)=>`${headers[i]||`第 ${i+1} 列`}：${inline(cell.tokens)}`).join('；')).join('\n'):headers.join('；'));
        break;
      }
      case 'hr': result.push('---');break;
      default: notes.add('包含尚需人工检查的原始格式，请确认转换结果。');result.push(token.raw||token.text||'');
    }
  }
  return result.filter(Boolean).join('\n\n');
}

/** Check Markdown constructs without interpreting thread separators as formatting. */
export function hasPostMarkdown(body:string):boolean {
  const tokens=marked.lexer(body.replace(/^\s*---\s*$/gm,''),{gfm:true});
  let found=false;
  marked.walkTokens(tokens,token=>{
    if(['heading','strong','em','del','codespan','code','table','image','html','blockquote'].includes(token.type)||token.type==='link'&&token.raw!==token.href)found=true;
  });
  return found;
}
export function hasPostImages(body:string):boolean {
  let found=false;
  marked.walkTokens(marked.lexer(body,{gfm:true}),token=>{if(token.type==='image')found=true;});
  return found;
}

// Keep URLs intact and respect grapheme clusters when a paragraph must split.
function units(text:string):string[]{
  const segmenter=new Intl.Segmenter(undefined,{granularity:'grapheme'});
  const chunks=text.split(/(!\[[^\]]*\](?:\([^\n)]*\)|\[[^\]\n]*\])|https?:\/\/[^\s]+)/g);
  return chunks.flatMap(chunk=>/^https?:\/\//.test(chunk)||/^!\[/.test(chunk)?[chunk]:Array.from(segmenter.segment(chunk),part=>part.segment));
}
function splitLong(text:string):string[]{
  const out:string[]=[];let current='';
  for(const unit of units(text)){
    if(current&&twitter.parseTweet(current+unit).weightedLength>280){out.push(current.trim());current='';}
    current+=unit;
  }
  if(current.trim())out.push(current.trim());
  return out;
}
function thread(text:string):string {
  const result:string[]=[];let current='';
  const flush=()=>{if(current.trim())result.push(current.trim());current='';};
  for(const paragraph of text.split(/\n{2,}/)){
    const p=paragraph.trim();if(!p)continue;
    if(p==='---'){flush();continue;}
    const candidate=current?current+'\n\n'+p:p;
    if(twitter.parseTweet(candidate).weightedLength<=280){current=candidate;continue;}
    flush();
    if(twitter.parseTweet(p).weightedLength<=280){current=p;continue;}
    const pieces=splitLong(p);result.push(...pieces.slice(0,-1));current=pieces.at(-1)||'';
  }
  flush();return result.join('\n\n---\n\n');
}

export function convertXPost(body:string,platform:'x_post'|'x_thread'):{body:string;notes:string[]} {
  const notes=new Set<string>();
  const converted=render(marked.lexer(body,{gfm:true}),notes).trim();
  if(hasPostImages(body)||/!\[[^\]]*\]\(/.test(converted))notes.add('图片标记仍保留，需手动移除并通过图片工具添加附件。');
  if(platform==='x_thread')notes.add('已按 X 加权字符数建议拆分，长段落可能在文字中间分开，请逐条检查语义。');
  return {body:platform==='x_thread'?thread(converted):converted,notes:[...notes]};
}
