import {isInspiredWechatTheme} from '../wechat-themes';

/** Only the newer Reader templates have this explicit cross-editor limitation. */
export function isNewWechatPortableTheme(theme:unknown):boolean{
  return isInspiredWechatTheme(theme);
}

export const wechatPortableThemeWarning = '当前 Reader 支持此公众号排版模板；旧版 Reader 或原公众号编辑器可能不支持该模板，请在目标编辑器核对排版。';
