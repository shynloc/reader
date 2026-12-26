/*
 * Derived from ACKS X Article Editor v0.4.0, src/services/images.ts,
 * revision e904f77d808b418ee3e1d7487bb4dee9f2c68bef.
 * Copyright (c) 2026 ACKS. MIT license: see ./LICENSE.
 * Reader adaptation uses plain code text, bounded work and abort support;
 * the original Markdown remains the source of truth.
 */
import type {RenderNode,RenderedPart} from './types';

export const X_RENDER_MAX_PARTS=20;
export const X_RENDER_MAX_SOURCE_UNITS=100_000;
export const X_RENDER_MAX_BYTES=10*1024*1024;
const MAX_TABLE_ROWS=2000,MAX_CODE_LINES=5000,MAX_TABLE_COLS=10;
const WIDTH=720,PADDING=24,MAX_TABLE_HEIGHT=1100,LINE_HEIGHT=26,CODE_LINES_PER_PAGE=36;
const FONT='16px system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';
const HEADER_FONT=`600 ${FONT}`;

function stopped(signal?:AbortSignal){if(signal?.aborted)throw new DOMException('图片生成已取消。','AbortError');}
function canvas(width:number,height:number){
  if(typeof document==='undefined')throw new Error('当前环境不支持浏览器 Canvas 出图。');
  const c=document.createElement('canvas');c.width=width*2;c.height=height*2;
  const ctx=c.getContext('2d');if(!ctx)throw new Error('浏览器未提供 Canvas，无法生成图片。');
  ctx.scale(2,2);ctx.font=FONT;ctx.textBaseline='top';return {c,ctx};
}
async function blobOf(c:HTMLCanvasElement,signal?:AbortSignal){
  stopped(signal);const blob=await new Promise<Blob>((resolve,reject)=>c.toBlob(value=>value?resolve(value):reject(new Error('图片生成失败，请缩小内容后重试。')),'image/png'));
  stopped(signal);if(blob.type!=='image/png'||blob.size===0||blob.size>X_RENDER_MAX_BYTES)throw new Error('生成的 PNG 为空、格式无效或超过 10 MiB。');return blob;
}
async function collect(c:HTMLCanvasElement,signal:AbortSignal|undefined,filename:string,source:string,kind:'code_png'|'table_png'):Promise<RenderedPart>{
  const width=c.width,height=c.height;try{return {blob:await blobOf(c,signal),width,height,filename,source,kind};}finally{c.width=0;c.height=0;}
}
/** Splits at grapheme boundaries when supported and otherwise preserves Unicode code points. */
function splitText(ctx:CanvasRenderingContext2D,value:string,max:number,limit:number):string[]{
  const iterable=typeof Intl.Segmenter==='function'?new Intl.Segmenter(undefined,{granularity:'grapheme'}).segment(value):Array.from(value,segment=>({segment}));
  const result:string[]=[];let line='';
  for(const part of iterable){let char=part.segment;if(char==='\n'||char==='\r'||char==='\r\n'){result.push(line);if(result.length>=limit)throw new Error('内容过长，请拆分后再生成图片。');line='';continue;}if(char==='\t')char='    ';const characterWidth=ctx.measureText(char).width;if(!Number.isFinite(characterWidth)||characterWidth>max)throw new Error('文字中存在无法完整放入图片的字符，请调整后重试。');if(line&&ctx.measureText(line+char).width>max){result.push(line);if(result.length>=limit)throw new Error('内容过长，请拆分后再生成图片。');line=char;}else line+=char;}
  result.push(line);return result;
}

/** Render an existing Markdown conversion node as bounded PNG parts in document order. */
export async function renderXNode(node:RenderNode,options:{signal?:AbortSignal}={}):Promise<RenderedPart[]>{
  const signal=options.signal;stopped(signal);
  if(!node||node.kind!=='render'||!['code','table'].includes(node.renderKind)||typeof node.source!=='string'||node.source.length>X_RENDER_MAX_SOURCE_UNITS)throw new Error('代码或表格来源无效，或超过 100,000 个字符单位。');
  const parts:RenderedPart[]=[];
  if(node.renderKind==='table'){
    const rows=node.rows;
    if(!Array.isArray(rows)||!rows.length||rows.length>MAX_TABLE_ROWS||rows.some(row=>!Array.isArray(row)||row.length>MAX_TABLE_COLS||row.some(cell=>typeof cell!=='string'||cell.length>X_RENDER_MAX_SOURCE_UNITS)))throw new Error('表格无效、超过 2,000 行或 10 列，请拆分后重试。');
    let cellUnits=0;for(const row of rows)for(const cell of row){cellUnits+=cell.length;if(cellUnits>X_RENDER_MAX_SOURCE_UNITS)throw new Error('表格内容过长，请拆分后再出图。');}
    const cols=Math.max(1,...rows.map(row=>row.length)),colWidth=(WIDTH-PADDING*2)/cols,measure=canvas(1,1).ctx;
    const laid=rows.map((row,index)=>{measure.font=index===0?HEADER_FONT:FONT;return row.map(value=>splitText(measure,value,colWidth-24,43));});
    const heights=laid.map(row=>Math.max(1,...row.map(cell=>cell.length))*LINE_HEIGHT+24);
    if(heights.some(height=>height>MAX_TABLE_HEIGHT))throw new Error('单个表格单元格过长，请拆分后再出图。');
    const groups:number[][]=[];let group=[0],height=heights[0];
    for(let i=1;i<rows.length;i++){
      stopped(signal);if(heights[0]+heights[i]>MAX_TABLE_HEIGHT)throw new Error('表头与表格行组合过长，请拆分后再出图。');
      if(height+heights[i]>MAX_TABLE_HEIGHT){groups.push(group);if(groups.length>=X_RENDER_MAX_PARTS)throw new Error('表格超过 20 张图片，请拆分表格。');group=[0];height=heights[0];}
      group.push(i);height+=heights[i];
    }
    groups.push(group);
    for(const [page,indices] of groups.entries()){
      stopped(signal);const h=indices.reduce((sum,i)=>sum+heights[i],0)+PADDING*2+(groups.length>1?24:0),{c,ctx}=canvas(WIDTH,h);
      ctx.fillStyle='#ffffff';ctx.fillRect(0,0,WIDTH,h);let y=PADDING;
      for(const i of indices){ctx.fillStyle=i===0?'#f2f4ef':'#ffffff';ctx.fillRect(PADDING,y,WIDTH-PADDING*2,heights[i]);
        for(let j=0;j<cols;j++){ctx.strokeStyle='#d9ded5';ctx.strokeRect(PADDING+j*colWidth,y,colWidth,heights[i]);ctx.fillStyle='#252b24';ctx.font=i===0?HEADER_FONT:FONT;
          for(const [line,value] of (laid[i]?.[j]??['']).entries())ctx.fillText(value,PADDING+j*colWidth+12,y+12+line*LINE_HEIGHT);
        }y+=heights[i];
      }
      if(groups.length>1){ctx.fillStyle='#62695f';ctx.font='12px sans-serif';ctx.fillText(`${page+1} / ${groups.length}`,PADDING,h-20);}
      parts.push(await collect(c,signal,`table-${page+1}.png`,node.source,'table_png'));
    }
  }else{
    const lines=node.source.split(/\r\n|\r|\n/);if(lines.length>MAX_CODE_LINES)throw new Error('代码块超过 5,000 行，请拆分后再出图。');
    const measure=canvas(1,1).ctx;measure.font='16px monospace';const wrapped:Array<{text:string;index:number;wrap:number}>=[];
    for(const [index,line] of lines.entries()){
      stopped(signal);const segments=splitText(measure,line.replace(/\t/g,'    '),WIDTH-100,CODE_LINES_PER_PAGE*X_RENDER_MAX_PARTS+1);
      for(const [wrap,text] of segments.entries()){wrapped.push({text,index,wrap});if(wrapped.length>CODE_LINES_PER_PAGE*X_RENDER_MAX_PARTS)throw new Error('代码块超过 20 张图片，请拆分后再出图。');}
    }
    const pages=Math.max(1,Math.ceil(wrapped.length/CODE_LINES_PER_PAGE));
    for(let page=0;page<pages;page++){
      stopped(signal);const slice=wrapped.slice(page*CODE_LINES_PER_PAGE,(page+1)*CODE_LINES_PER_PAGE),height=56+Math.max(1,slice.length)*LINE_HEIGHT+24,{c,ctx}=canvas(WIDTH,height);
      ctx.fillStyle='#f7f8f5';ctx.fillRect(0,0,WIDTH,height);ctx.fillStyle='#657160';ctx.font='12px sans-serif';ctx.fillText(`${(node.lang||'text').slice(0,80)}${pages>1?` · ${page+1} / ${pages}`:''}`,PADDING,18);
      for(const [j,line] of slice.entries()){const y=50+j*LINE_HEIGHT;ctx.fillStyle='#8b9487';ctx.font='12px monospace';ctx.fillText(line.wrap?'↳':String(line.index+1),PADDING,y+2);ctx.font='16px monospace';ctx.fillStyle='#253322';ctx.fillText(line.text,64,y);}
      parts.push(await collect(c,signal,`code-${page+1}.png`,node.source,'code_png'));
    }
  }
  return parts;
}
