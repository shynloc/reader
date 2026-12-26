import {normalizeWechatTypography,type WechatTypography} from '../wechat-typography';
import {isWechatTheme,type WechatThemeId} from '../wechat-themes';

export type WechatPreset={name:string;platform:'wechat';theme:WechatThemeId;typography:WechatTypography|null};

/** A preset holds only supported values, never executable CSS or a live draft reference. */
export function normalizeWechatPreset(value:unknown):WechatPreset{
  if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('排版预设需要有效参数。');
  const data=value as Record<string,unknown>;
  if(Object.keys(data).some(key=>!['name','platform','theme','typography'].includes(key)))throw new Error('排版预设包含不支持的字段。');
  if(typeof data.name!=='string'||!data.name.trim()||data.name.length>100)throw new Error('预设名称需要1至100个字符。');
  if(data.platform!=='wechat'||!isWechatTheme(data.theme))throw new Error('请选择有效的公众号排版风格。');
  const typography=normalizeWechatTypography(data.typography)||null;
  return {name:data.name.trim(),platform:'wechat',theme:data.theme,typography};
}
