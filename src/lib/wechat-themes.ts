/** Stable IDs shared by the editor, saved presets and platform formatter.
 * The three v1 palettes are inspired by the ACKS WeChat editor (MIT), not
 * reproductions of its browser-computed themes or decorative assets. Keep
 * their rendering immutable once publication tasks can reference them.
 */
export const wechatThemes = [
  {id:'editorial',label:'清晰编辑风格'},
  {id:'klein',label:'克莱因蓝'},
  {id:'ember',label:'烈焰橙'},
  {id:'red-white-v1',label:'红白评论'},
  {id:'graphite-v1',label:'石墨灰'},
  {id:'warm-orange-v1',label:'暖橙阅读'},
] as const;

export type WechatThemeId = typeof wechatThemes[number]['id'];

export function isWechatTheme(value:unknown):value is WechatThemeId {
  return typeof value==='string' && wechatThemes.some(theme=>theme.id===value);
}

export function isInspiredWechatTheme(value:unknown):value is 'red-white-v1'|'graphite-v1'|'warm-orange-v1' {
  return value==='red-white-v1'||value==='graphite-v1'||value==='warm-orange-v1';
}
