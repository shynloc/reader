import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {query} from '../src/lib/db';
import {ensureWorkbenchSchema} from '../src/lib/workbench/schema';
import {importReaderBundle,migrateReadingState} from '../src/lib/workbench/import-reader';
import type {Actor} from '../src/lib/workbench/types';

/** Usage: npx tsx scripts/import-reader.ts --file data/reader/reader-business-baseline.json [--apply] [--state browser-marks.json] */
async function main(){
  const args=process.argv.slice(2),value=(key:string)=>{const index=args.indexOf(key);if(index<0)return undefined;if(!args[index+1]||args[index+1].startsWith('--'))throw new Error(key+' 需要文件路径');return args[index+1];};
  const file=value('--file'),stateFile=value('--state');if(!file&&!stateFile)throw new Error('请用 --file 提供 Reader 业务导出 JSON；可另用 --state 提供 {readIds,starIds}。默认仅预演，--apply 才写入。');
  await ensureWorkbenchSchema();
  const ownerId=value('--owner-id');
  const owners=await query<{id:string;name:string}>('SELECT id,name FROM wb_users WHERE ($1::text IS NULL OR id=$1) ORDER BY created_at LIMIT 2',[ownerId||null]);
  if(!owners.rows.length)throw new Error('请先通过工作台建立 Owner 账号；此命令不会创建用户。');
  if(owners.rows.length>1&&!ownerId)throw new Error('存在多个 Owner，请用 --owner-id 明确导入身份。');
  const actor:Actor={...owners.rows[0],type:'owner',scopes:['*']};
  const input=file?JSON.parse(await readFile(resolve(file),'utf8')):undefined;
  if(input)console.log(JSON.stringify(await importReaderBundle(actor,input,{dryRun:!args.includes('--apply')}),null,2));
  if(stateFile){const state=JSON.parse(await readFile(resolve(stateFile),'utf8'));if(args.includes('--apply'))console.log(JSON.stringify(await migrateReadingState(actor,state),null,2));else console.log(JSON.stringify({dryRun:true,message:'阅读状态未写入。确认业务包导入后，使用 --apply --state 迁移已读和收藏；未匹配旧ID会列入报告。',readCount:Array.isArray(state.readIds)?state.readIds.length:0,starCount:Array.isArray(state.starIds)?state.starIds.length:0},null,2));}
}
main().catch(error=>{console.error(error instanceof Error?error.message:'Reader 导入失败');process.exitCode=1;}).finally(async()=>{const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>;readerPool?:{end:()=>Promise<unknown>}};if(state.readerEmbedded)await(await state.readerEmbedded).close();if(state.readerPool)await state.readerPool.end();});
