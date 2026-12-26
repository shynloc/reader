const formatters=new Map<string,Intl.DateTimeFormat>();
function formatter(zone:string){
 if(!zone)throw new Error('请先为账号设置时区。');
 let result=formatters.get(zone);if(!result){try{result=new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});}catch{throw new Error('账号时区无效，请在设置中修正。');}formatters.set(zone,result);}return result;
}
function fields(instant:number,zone:string){return Object.fromEntries(formatter(zone).formatToParts(new Date(instant)).filter(p=>p.type!=='literal').map(p=>[p.type,p.value]));}
export function zonedInput(instant:string|number|Date,zone:string){const at=new Date(instant).valueOf();if(!Number.isFinite(at))throw new Error('时间无效。');const p=fields(at,zone);return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;}
/** Return every matching instant, so DST folds require an explicit choice and gaps never shift silently. */
export function possibleInstants(local:string,zone:string):string[]{
 formatter(zone);
 const match=/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(local);if(!match)throw new Error('请选择完整的当地日期与时间。');
 const [,year,month,day,hour,minute]=match.map(Number),nominal=Date.UTC(year,month-1,day,hour,minute);
 if(year<100||month<1||month>12||day<1||hour>23||minute>59||new Date(nominal).toISOString().slice(0,16)!==local)throw new Error('当地日期或时间无效。');
 const offsets=new Set<number>();
 for(let hours=-36;hours<=36;hours+=3){const sample=nominal+hours*3600000,p=fields(sample,zone),localUTC=Date.UTC(Number(p.year),Number(p.month)-1,Number(p.day),Number(p.hour),Number(p.minute),Number(p.second));offsets.add(localUTC-sample);}
 return [...offsets].map(offset=>nominal-offset).filter(instant=>zonedInput(instant,zone)===local).sort((a,b)=>a-b).map(instant=>new Date(instant).toISOString());
}
export function zonedInputToUTC(local:string,zone:string,choice?:'earlier'|'later'){
 const choices=possibleInstants(local,zone);if(!choices.length)throw new Error('该当地时间因夏令时或时区调整而不存在，请选择其他时间。');
 if(choices.length>1&&!choice)throw new Error('该当地时间出现两次，请明确选择较早或较晚的一次。');return choice==='later'?choices.at(-1)!:choices[0];
}
export function formatZonedTime(instant:string,zone:string){formatter(zone);if(!Number.isFinite(Date.parse(instant)))throw new Error('时间无效。');return new Intl.DateTimeFormat('zh-CN',{timeZone:zone,dateStyle:'medium',timeStyle:'long'}).format(new Date(instant))+' · '+zone;}
