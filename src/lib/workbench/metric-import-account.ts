import type {RecordData} from './types';
export type MetricImportAccount={id:string;revision?:number;data:RecordData};

const platforms:Record<string,string>={
  x:'x',twitter:'x',x_post:'x',x_thread:'x',x_article:'x',thread:'x',xarticle:'x',
  wechat:'wechat',weixin:'wechat','weixin-official':'wechat','微信公众号':'wechat','公众号':'wechat',
  blog:'blog',wordpress:'blog',wp:'blog','博客':'blog',
  xiaohongshu:'xiaohongshu',xhs:'xiaohongshu','小红书':'xiaohongshu',
  douyin:'douyin','抖音':'douyin','weixin-video':'weixin-video',wechat_video:'weixin-video','视频号':'weixin-video',
  kuaishou:'kuaishou','快手':'kuaishou',weibo:'weibo','微博':'weibo',manual:'manual','人工平台':'manual','人工发布':'manual',
};
const folded=(value:unknown)=>typeof value==='string'?value.trim().toLowerCase():'';
const handle=(value:unknown)=>folded(value).replace(/^@/,'');
export const metricImportPlatform=(value:string)=>Object.hasOwn(platforms,folded(value))?platforms[folded(value)]:null;
type Resolution={account?:MetricImportAccount;identity:string;error?:string};

/** Explicit row identities constrain each other; the default never repairs an unknown/contradictory row. */
export function resolveMetricImportAccount(row:RecordData,accounts:MetricImportAccount[],defaultAccount=''):Resolution{
  const values:Record<string,string>={};
  for(const key of ['accountId','account','accountName','handle','platform']){
    const value=row[key];if(value===undefined||value===null||value===''){values[key]='';continue;}
    if(typeof value!=='string'||value.length>(key==='accountId'?128:300))return {identity:'',error:key+' 必须是有效的文本字段'};
    values[key]=value.trim();
  }
  const identity=values.accountId||values.account||values.accountName||values.handle||defaultAccount;
  const failed=(error:string):Resolution=>({identity,error});
  let candidates=accounts;
  if(values.accountId){candidates=accounts.filter(account=>account.id===values.accountId);if(candidates.length!==1)return failed('无法匹配显式 accountId：'+values.accountId);}
  const platform=values.platform?metricImportPlatform(values.platform):null;
  if(values.platform&&!platform)return failed('不支持的平台标识：'+values.platform+'；请使用明确的平台允许值，例如 x/twitter、wechat 或 blog/wordpress');
  const constraints=(['account','accountName','handle'] as const).filter(key=>!!values[key]);
  const matches=(account:MetricImportAccount,key:typeof constraints[number])=>key==='handle'?!!handle(account.data.handle||account.data.username)&&handle(account.data.handle||account.data.username)===handle(values[key]):key==='accountName'?folded(account.data.name)===folded(values[key]):account.id===values[key]||folded(account.data.name)===folded(values[key])||!!handle(account.data.handle||account.data.username)&&handle(account.data.handle||account.data.username)===handle(values[key]);
  for(const key of constraints){
    const matched=candidates.filter(account=>matches(account,key));
    if(!matched.length)return failed(values.accountId?'显式 accountId 与行内 '+key+' 冲突':constraints.length>1?'行内账号身份相互冲突或无法匹配：'+key:'无法匹配账号：'+values[key]);
    candidates=matched;
  }
  if(!values.accountId&&!constraints.length){
    if(!defaultAccount)return failed('请提供 accountId、账号名称或 handle，或选择默认账号');
    candidates=accounts.filter(account=>account.id===defaultAccount);if(candidates.length!==1)return failed('默认账号不存在，请重新选择');
  }
  if(platform){candidates=candidates.filter(account=>metricImportPlatform(String(account.data.platform||''))===platform);if(!candidates.length)return failed('行内账号身份与 platform 冲突或无法匹配');}
  if(candidates.length>1)return failed('账号匹配多项，请提供 accountId 或更明确的 platform／handle');
  if(candidates.length!==1)return failed('无法匹配账号：'+identity);
  return {identity,account:candidates[0]};
}
