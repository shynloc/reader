import { extractLegacyRecords, importLegacyRecords } from '../src/lib/workbench/import-legacy';
import { query } from '../src/lib/db';
import type { Actor } from '../src/lib/workbench/types';

async function main() {
  const args=process.argv.slice(2),directoryIndex=args.indexOf('--directory');
  const input={directory:directoryIndex>=0?args[directoryIndex+1]:undefined,dryRun:!args.includes('--apply')};
  if(args.includes('--inspect')){
    const records=await extractLegacyRecords(input);console.log(JSON.stringify({count:records.length,counts:records.reduce((counts,r)=>{counts[r.kind]=(counts[r.kind]||0)+1;return counts;},{} as Record<string,number>),records},null,2));return;
  }
  const result=await query<{id:string;name:string}>('SELECT id,name FROM wb_users LIMIT 1');
  if(!result.rows[0])throw new Error('请先通过工作台建立 Owner 账号，再执行导入。可使用 --inspect 查看公开种子；默认仅预演，--apply 才写入。');
  const owner=result.rows[0];const actor:Actor={id:owner.id,type:'owner',name:owner.name,scopes:['*']};
  console.log(JSON.stringify(await importLegacyRecords(actor,input),null,2));
}
main().catch(error=>{console.error(error.message);process.exitCode=1;});
