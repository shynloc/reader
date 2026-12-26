/** Shared by the browser editor, portable metadata and server publication freeze. */
export type WechatFontPreset='system'|'sans'|'serif';
export type WechatTypography={fontPreset?:WechatFontPreset;size?:number;lineHeight?:number;paragraphGap?:number;letterSpacing?:number};
export const wechatFontPresets:ReadonlyArray<{id:WechatFontPreset;label:string;css:string}>=[
  {id:'system',label:'跟随系统',css:"system-ui,-apple-system,BlinkMacSystemFont,'Microsoft YaHei',sans-serif"},
  {id:'sans',label:'黑体 / 无衬线',css:"'PingFang SC','Microsoft YaHei','Noto Sans CJK SC',Arial,sans-serif"},
  {id:'serif',label:'宋体 / 衬线',css:"SimSun,'Songti SC','Noto Serif CJK SC',serif"},
];
export const wechatTypographyDefaults:Readonly<Required<WechatTypography>>={fontPreset:'system',size:16,lineHeight:1.9,paragraphGap:20,letterSpacing:0.4};
export const wechatTypographyLimits={size:{min:14,max:22,step:1},lineHeight:{min:1.3,max:2.4,step:0.05},paragraphGap:{min:0,max:40,step:1},letterSpacing:{min:0,max:3,step:0.1}} as const;
export class WechatTypographyError extends Error{
  readonly code='invalid_wechat_typography';
  constructor(message:string){super(message);this.name='WechatTypographyError';}
}
/** Absent metadata stays absent: do not silently rewrite legacy output or frozen hashes. */
export function normalizeWechatTypography(value:unknown):WechatTypography|undefined{
  if(value===undefined||value===null)return undefined;
  if(!value||typeof value!=='object'||Array.isArray(value)||![Object.prototype,null].includes(Object.getPrototypeOf(value)))throw new WechatTypographyError('公众号排版设置需要有效的参数对象。');
  const raw=value as Record<string,unknown>,allowed=['fontPreset','size','lineHeight','paragraphGap','letterSpacing'];
  if(Object.keys(raw).some(key=>!allowed.includes(key))||Object.getOwnPropertySymbols(raw).length)throw new WechatTypographyError('公众号排版只支持字体、字号、行距、段距与字距，不能添加自定义样式。');
  const result:WechatTypography={};
  if(Object.prototype.hasOwnProperty.call(raw,'fontPreset')){
    if(typeof raw.fontPreset!=='string'||!wechatFontPresets.some(font=>font.id===raw.fontPreset))throw new WechatTypographyError('请选择已有的系统、黑体或宋体字体预设。');
    result.fontPreset=raw.fontPreset as WechatFontPreset;
  }
  const labels={size:'正文字号',lineHeight:'正文行距',paragraphGap:'段落间距',letterSpacing:'字距'};
  for(const key of ['size','lineHeight','paragraphGap','letterSpacing'] as const){
    if(!Object.prototype.hasOwnProperty.call(raw,key))continue;
    const number=raw[key],limit=wechatTypographyLimits[key],integer=key==='size'||key==='paragraphGap';
    if(typeof number!=='number'||!Number.isFinite(number)||number<limit.min||number>limit.max||(integer?!Number.isInteger(number):Math.abs(Math.round(number*100)/100-number)>1e-8))throw new WechatTypographyError(labels[key]+'需要'+limit.min+'至'+limit.max+'之间的'+(integer?'整数。':'数值，最多两位小数。'));
    result[key]=Object.is(number,-0)?0:number;
  }
  return Object.keys(result).length?result:undefined;
}
export function resolveWechatTypography(value:unknown):Required<WechatTypography>{return {...wechatTypographyDefaults,...normalizeWechatTypography(value)};}
