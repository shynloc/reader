import {unified} from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';

export type OutlineEntry={level:number;label:string;from:number;to:number;line:number};

type Node={
  type:string;
  value?:string;
  alt?:string|null;
  depth?:number;
  children?:Node[];
  position?:{start?:{line?:number;offset?:number};end?:{offset?:number}};
};

const parser=unified().use(remarkParse).use(remarkGfm);

/** A label is display text only. Source remains the authoritative Markdown. */
function headingText(node:Node):string{
  if(node.type==='html')return '';
  if(node.type==='image'||node.type==='imageReference')return node.alt||'';
  if(node.type==='break')return ' ';
  if(typeof node.value==='string')return node.value;
  return (node.children||[]).map(headingText).join('');
}

/**
 * Heading offsets address the document held by the current CodeMirror editor.
 * Its default text model normalizes CRLF and lone CR to LF, so parse that same
 * representation; offsets are JavaScript/CodeMirror UTF-16 code units.
 * This function never modifies or returns a replacement for the source.
 */
export function documentOutline(source:string):OutlineEntry[]{
  const editorText=source.replace(/\r\n?/g,'\n');
  const root=parser.parse(editorText) as unknown as Node;
  const entries:OutlineEntry[]=[];
  const visit=(node:Node)=>{
    if(node.type==='heading'){
      const level=node.depth,from=node.position?.start?.offset,to=node.position?.end?.offset,line=node.position?.start?.line;
      if(typeof level==='number'&&Number.isInteger(level)&&level>=1&&level<=6&&typeof from==='number'&&Number.isInteger(from)&&typeof to==='number'&&Number.isInteger(to)&&typeof line==='number'&&Number.isInteger(line)&&from>=0&&to>=from&&to<=editorText.length&&line>=1){
        const label=headingText(node).replace(/\s+/gu,' ').trim()||'（无标题）';
        entries.push({level,label,from,to,line});
      }
    }
    for(const child of node.children||[])visit(child);
  };
  visit(root);
  return entries;
}
