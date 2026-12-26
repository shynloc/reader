import {calendarDateAt,isCalendarTimezone} from './calendar-dates';

export const platformProfileMetricNames={followers:'粉丝',following:'正在关注',posts:'累计帖数'} as const;
export type PlatformProfileMetricKey=keyof typeof platformProfileMetricNames;
export type PlatformMetricCandidate={accountId:string;platform:'x';identity:{id:string;username:string};asOf:string;observedAt:string;timezone:string;scope:'account-profile';period:'账号资料观测时点';source:string;values:Partial<Record<PlatformProfileMetricKey,number>>;metricPrecision:Partial<Record<PlatformProfileMetricKey,'exact'>>;metricLevels:Partial<Record<PlatformProfileMetricKey,'account'>>;warnings:string[]};
export type PlatformMetricPreview={candidate:PlatformMetricCandidate;previewToken:string;expiresAt:string;message:string};
const text=(value:unknown)=>typeof value==='string'?value.trim():'';
const object=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);

/** The deployed /opt/x-mcp/server.py get_me formatter; Bio/Name/footer text never enters the projection. */
export function parseDeployedXProfileText(value:string):Record<string,unknown>{
  if(value.length>20000)throw new Error('X get_me 资料文本超过已支持的格式范围。');
  const input=value.replace(/\r\n/g,'\n'),identity=/^ID: @([a-zA-Z0-9_]{1,50}) \((\d{1,30})\)\nName: /.exec(input);
  const counts=/\nFollowers: (0|[1-9]\d*|\?|None)  Following: (0|[1-9]\d*|\?|None)  Posts: (0|[1-9]\d*|\?|None)(?:\nlimits: [^\r\n]*)?\s*$/.exec(input);
  if(!identity||!counts||!input.slice(identity[0].length,counts.index).includes('\nBio: '))throw new Error('X get_me 未返回已支持的账号资料格式，请核对授权、额度或服务版本。');
  const metrics:Record<string,number>={};for(const [index,key] of ['followers_count','following_count','tweet_count'].entries()){const raw=counts[index+1];if(raw==='?'||raw==='None')continue;const number=Number(raw);if(!Number.isSafeInteger(number)||number<0)throw new Error('X get_me 的账号计数超出可靠整数范围。');metrics[key]=number;}
  return {data:{id:identity[2],username:identity[1],public_metrics:metrics}};
}

/** Project only this verified account's documented get_me public counters; never return the raw response. */
export function normalizeXProfileMetrics(raw:unknown,account:{id:string;data:Record<string,unknown>},observedAt:string):PlatformMetricCandidate{
  if(typeof raw==='string')raw=parseDeployedXProfileText(raw);
  if(!object(raw))throw new Error('X 接口未返回有效账号资料。');
  const profile=object(raw.data)?raw.data:raw;
  const id=text(profile.id),username=text(profile.username).replace(/^@/,''),expectedHandle=text(account.data.handle||account.data.username).replace(/^@/,'').toLowerCase(),expectedId=text(account.data.externalId);
  if(!/^\d{1,30}$/.test(id)||!/^\w{1,50}$/.test(username))throw new Error('X 接口未返回可核对的账号身份。');
  if(!expectedHandle&&!expectedId)throw new Error('请先在账号设置中填写真实 X handle 或平台用户 ID，再读取指标。');
  if(expectedHandle&&username.toLowerCase()!==expectedHandle||expectedId&&id!==expectedId)throw new Error('连接器中的 X 身份与所选账号不一致，未返回或保存指标。');
  const timezone=text(account.data.timezone);if(!isCalendarTimezone(timezone))throw new Error('请先为所选账号配置有效的平台时区。');
  const asOf=calendarDateAt(observedAt,timezone);if(!asOf)throw new Error('读取观测时间无效。');
  const counters=object(profile.public_metrics)?profile.public_metrics:null;if(!counters)throw new Error('X get_me 未返回 public_metrics；该连接当前不能提供账号计数。');
  const fields={followers:'followers_count',following:'following_count',posts:'tweet_count'} as const,values:PlatformMetricCandidate['values']={},metricPrecision:PlatformMetricCandidate['metricPrecision']={},metricLevels:PlatformMetricCandidate['metricLevels']={},warnings:string[]=[];
  for(const [key,field] of Object.entries(fields) as Array<[PlatformProfileMetricKey,typeof fields[PlatformProfileMetricKey]]>){
    const value=counters[field];if(value===undefined||value===null){warnings.push(platformProfileMetricNames[key]+'未由接口提供，保持缺失。');continue;}
    if(typeof value!=='number'||!Number.isSafeInteger(value)||value<0)throw new Error('X 接口的'+platformProfileMetricNames[key]+'计数不是可核实的非负整数，未生成候选。');
    values[key]=value;metricPrecision[key]='exact';metricLevels[key]='account';
  }
  if(!Object.keys(values).length)throw new Error('X get_me 未提供可用的账号计数。');
  warnings.push('这里只读取账号资料总量；不包含曝光、认证粉丝、收益资格曝光或逐帖归因。','业务日期按本次读取的账号时区计算，表示观测日，不表示平台报表统计窗口。');
  return {accountId:account.id,platform:'x',identity:{id,username},asOf,observedAt,timezone,scope:'account-profile',period:'账号资料观测时点',source:'网站 X MCP get_me · @'+username,values,metricPrecision,metricLevels,warnings};
}
