import {listenFetchFixture} from './helpers/fetch-fixture';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createServer} from 'node:http';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

const execute=promisify(execFile);
const python=process.env.PYTHON_BIN||(process.platform==='win32'&&existsSync('C:/Program Files/Python312/python.exe')?'C:/Program Files/Python312/python.exe':'python3');

test('optional morning wrapper consumes real due-plan HTTP before executing any RSS collector',async(t)=>{
  let mode:'empty'|'due'|'error'|'invalid'|'malformed'='empty';const requests:string[]=[];
  const topic={id:83,name:'Fixture industry',slug:'fixture-industry',query_hints:'Fixture custom source keywords',enabled:true,collection_interval_days:7,date:'2026-10-28',eligible:true,forced:false,lastReadyDate:'2026-10-21',nextEligibleDate:'2026-10-28',reason:'due',invalidReadyCount:0};
  const server=createServer((req,res)=>{requests.push(req.url||'');res.setHeader('Content-Type','application/json');if(mode==='error'){res.statusCode=503;res.end('Upstream text must not be echoed');return;}if(mode==='malformed'){res.end('{broken upstream text');return;}const selected=mode==='due'?[topic]:mode==='invalid'?[{...topic,eligible:false}]:[];res.end(JSON.stringify({date:'2026-10-28',timezone:'Asia/Shanghai',force:false,topics:selected,plan:[topic]}));});
  await listenFetchFixture(server);
  const base='http://127.0.0.1:'+(server.address() as {port:number}).port,root=mkdtempSync(join(tmpdir(),'wb-morning-plan-'));mkdirSync(join(root,'scripts'));
  writeFileSync(join(root,'scripts','collect_feeds.py'),"import json,pathlib,sys\np=pathlib.Path(__file__).parents[1]/'collector-calls.json'\ncalls=json.loads(p.read_text()) if p.exists() else []\ncalls.append(sys.argv[1:])\np.write_text(json.dumps(calls))\npathlib.Path(sys.argv[-1]).write_text('{}')\n");
  const run=()=>execute(python,['scripts/run_morning_plan.py','--root',root,'--base-url',base,'--date','2026-10-28'],{cwd:process.cwd(),timeout:30_000});
  try{
    await t.test('empty due plan is successful and executes no RSS or MiMo',async()=>{const result=await run();assert.match(result.stdout,/RSS\/MiMo skipped/);assert.equal(existsSync(join(root,'collector-calls.json')),false);assert.equal(requests.at(-1),'/api/topics?collectionDue=1&date=2026-10-28');const saved=JSON.parse(readFileSync(join(root,'var','collection-plan-2026-10-28.json'),'utf8'));assert.deepEqual(saved.topics,[]);});
    await t.test('eligible plan is persisted with actual topic hints and calls RSS once with its original 36h window',async()=>{mode='due';const result=await run();assert.match(result.stdout,/due_topics=1/);assert.match(result.stdout,/recheck the same plan before writing/);assert.deepEqual(JSON.parse(readFileSync(join(root,'var','collection-plan-2026-10-28.json'),'utf8')).topics,[topic]);const calls=JSON.parse(readFileSync(join(root,'collector-calls.json'),'utf8'));assert.equal(calls.length,1);assert.deepEqual(calls[0].slice(0,3),['--hours','36','--out']);assert.equal(calls[0][3],join(root,'var','candidates-2026-10-28.json'));});
    await t.test('HTTP failure, malformed plan and ineligible entries block instead of falling back to all topics',async()=>{for(const failure of ['error','invalid','malformed'] as const){mode=failure;await assert.rejects(run(),error=>{const result=error as Error&{code:number;stderr:string};assert.equal(result.code,1);assert.match(result.stderr,/blocked: collection plan/);assert.doesNotMatch(result.stderr,/Upstream text|broken upstream/);return true;});}assert.equal(JSON.parse(readFileSync(join(root,'collector-calls.json'),'utf8')).length,1);});
    await t.test('shell entry delegates to the verified helper, without unconditional legacy collection',()=>{const wrapper=readFileSync(join(process.cwd(),'scripts','run_morning.sh'),'utf8');assert.match(wrapper,/exec .*PYTHON_BIN/);assert.match(wrapper,/run_morning_plan\.py/);assert.doesNotMatch(wrapper,/collect_feeds\.py/);});
  }finally{await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}
});
