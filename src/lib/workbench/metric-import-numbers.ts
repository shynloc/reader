/** Decimal normalization is lexical: exact round-trip means that the number
 * serializes back to the same decimal value, not that binary floats are exact. */
const decimalPattern=/^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/;
function decimalIdentity(value:string):string|null{
  const match=decimalPattern.exec(value);if(!match||(!match[2]&&!match[3]))return null;
  let digits=(match[2]||'')+(match[3]||'');digits=digits.replace(/^0+/,'');
  if(!digits)return '0';
  const expText=match[4]||'0',magnitude=expText.replace(/^[+-]?0*/,'');
  if(magnitude.length>6)return null;
  let exponent=Number(expText)-(match[3]||'').length;
  const trailing=/0+$/.exec(digits)?.[0].length||0;if(trailing){digits=digits.slice(0,-trailing);exponent+=trailing;}
  return (match[1]==='-'?'-':'')+digits+'e'+exponent;
}

/** JSON backup compatibility: a decimal token may be retained as a JS number
 * when serialization produces the same decimal value. This does not establish
 * safe-integer precision or authorize exact metric calculations. */
export function jsonNumberRoundTrips(token:string):boolean{
  const identity=decimalIdentity(token),value=Number(token);
  return identity!==null&&Number.isFinite(value)&&!Object.is(value,-0)&&decimalIdentity(String(value))===identity;
}

/** Numeric strings that cannot survive an exact decimal round trip are left
 * untouched; arbitrary labels and approximate values remain strings. */
export function normalizeMetricNumber(value:unknown):{value:unknown;preserved:boolean}{
  if(typeof value==='number')return !Number.isFinite(value)?{value:String(value),preserved:true}:{value,preserved:Math.abs(value)>Number.MAX_SAFE_INTEGER||Object.is(value,-0)};
  if(typeof value!=='string')return {value,preserved:false};
  const trimmed=value.trim(),identity=decimalIdentity(trimmed);
  if(identity===null){return {value,preserved:/^[+-]?(?:(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?|Infinity|NaN)$/i.test(trimmed)};}
  const n=Number(trimmed);
  if(!Number.isFinite(n)||Math.abs(n)>Number.MAX_SAFE_INTEGER||Object.is(n,-0)||decimalIdentity(String(n))!==identity)return {value,preserved:true};
  return {value:n,preserved:false};
}

export type PreservedNumberToken={path:Array<string|number>;token:string};
export function assertUniqueObjectKeys(source:string){
  const stack:Array<{kind:'object'|'array';keys:Set<string>;keyExpected:boolean}>=[];
  for(let i=0;i<source.length;i++){
    const char=source[i],top=stack.at(-1);
    if(char==='"'){
      const start=i++;let escaped=false;while(i<source.length){const next=source[i];if(escaped)escaped=false;else if(next==='\\')escaped=true;else if(next==='"')break;i++;}
      if(top?.kind==='object'&&top.keyExpected){const key=JSON.parse(source.slice(start,i+1));if(top.keys.has(key))throw new Error('JSON 对象包含重复字段：'+key);top.keys.add(key);top.keyExpected=false;}
    }else if(char==='{')stack.push({kind:'object',keys:new Set(),keyExpected:true});
    else if(char==='[')stack.push({kind:'array',keys:new Set(),keyExpected:false});
    else if(char==='}'||char===']')stack.pop();
    else if(char===','&&top?.kind==='object')top.keyExpected=true;
  }
}
/** Validate JSON normally, then mark every unquoted numeric token before parsing
 * again so safe and unsafe spellings remain distinguishable from strings.
 * Marker keys are chosen after inspecting decoded keys to avoid collisions. */
export function parseMetricJSONLossless(content:string):{value:unknown;preservedNumbers:PreservedNumberToken[];numberTokens:PreservedNumberToken[]}{
  const source=content.replace(/^\uFEFF/,'');
  const validated:unknown=JSON.parse(source);assertUniqueObjectKeys(source);const keys=new Set<string>(),objects:unknown[]=[validated];
  while(objects.length){const current=objects.pop();if(!current||typeof current!=='object')continue;for(const key of Object.keys(current)){keys.add(key);objects.push((current as Record<string,unknown>)[key]);}}
  let marker='__reader_preserved_number__',suffix=0;while(keys.has(marker))marker='__reader_preserved_number_'+(++suffix)+'__';
  const output:string[]=[];let cursor=0,emitted=0;const number=/-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  while(cursor<source.length){
    const char=source[cursor];
    if(char==='"'){
      cursor++;let escaped=false;
      while(cursor<source.length){const c=source[cursor++];if(escaped)escaped=false;else if(c==='\\')escaped=true;else if(c==='"')break;}
      continue;
    }
    if(char==='-'||char>='0'&&char<='9'){
      number.lastIndex=cursor;const token=number.exec(source);
      if(token){const raw=token[0];output.push(source.slice(emitted,cursor),'{'+JSON.stringify(marker)+':'+JSON.stringify(raw)+'}');emitted=cursor+raw.length;cursor+=raw.length;continue;}
    }
    cursor++;
  }
  output.push(source.slice(emitted));
  const holder:{value:unknown}={value:JSON.parse(output.join(''))},preservedNumbers:PreservedNumberToken[]=[],numberTokens:PreservedNumberToken[]=[];
  const pending:Array<{parent:Record<string,unknown>|unknown[];key:string|number;path:Array<string|number>}>=[{parent:holder,key:'value',path:[]}];
  while(pending.length){
    const item=pending.pop()!;if(item.path.length>256)throw new Error('JSON 嵌套超过安全处理上限。');const current=(item.parent as Record<string|number,unknown>)[item.key];
    if(!current||typeof current!=='object')continue;
    if(!Array.isArray(current)&&Object.keys(current).length===1&&Object.hasOwn(current,marker)){
      const token=(current as Record<string,unknown>)[marker];if(typeof token!=='string')throw new Error('JSON 数字保真检查失败。');
      const normalized=normalizeMetricNumber(token);if(normalized.preserved)preservedNumbers.push({path:item.path,token});numberTokens.push({path:item.path,token});(item.parent as Record<string|number,unknown>)[item.key]=normalized.value;continue;
    }
    if(Array.isArray(current)){for(let index=current.length-1;index>=0;index--)pending.push({parent:current,key:index,path:[...item.path,index]});}
    else{const names=Object.keys(current);for(let index=names.length-1;index>=0;index--){const key=names[index];pending.push({parent:current as Record<string,unknown>,key,path:[...item.path,key]});}}
  }
  return {value:holder.value,preservedNumbers,numberTokens};
}
