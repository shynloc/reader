export type NavigableRecord={id:string;kind:string;data?:Record<string,unknown>;deletedAt?:string|null};
export type RecordDestination={page:'read'|'topics'|'create'|'publish'|'analytics'|'settings';id:string};
const pages:Record<string,RecordDestination['page']>={articles:'read',topics:'topics',projects:'create',variants:'create',tasks:'publish',metrics:'analytics',analyses:'analytics',accounts:'settings',connectors:'settings',models:'settings',search:'settings',sources:'read',assets:'settings'};
const settingsTabs=new Set(['accounts','connectors','models','search','sources','assets','agents','audit','data','reading-themes','workflow','account-workflow','policy']);
export function validSelectionId(value:unknown):value is string{return typeof value==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}$/.test(value);}
/** Preserve the matching record ID: a platform version must open that version, not only its parent project. */
export function recordDestination(record:NavigableRecord):RecordDestination{
  if(!record||!validSelectionId(record.id))throw new Error('记录标识无效，暂时无法定位。');
  if(record.deletedAt)throw new Error('这条记录已移除，无法打开当前版本。');
  const page=pages[record.kind];if(!page)throw new Error('未知记录类型，暂时无法定位。');return {page,id:record.id};
}
/** A bounded set of kinds for direct URL selection; tab names are never treated as record IDs. */
export function selectionKinds(page:string,selection:unknown):string[]{
  if(!validSelectionId(selection))return [];if(page==='settings'&&settingsTabs.has(selection)||page==='read'&&selection==='rss')return [];
  const candidates:Record<string,string[]>={read:['articles','sources'],topics:['topics'],create:['variants','projects'],publish:['tasks','variants'],analytics:['metrics','analyses','accounts','tasks'],settings:selection.startsWith('asset-')?['assets']:['accounts','connectors','models','search','sources','assets']};return candidates[page]||[];
}
