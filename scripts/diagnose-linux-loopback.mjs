/** Tiny, explicit, no-npm Docker-network/SSH-loopback diagnostic. */
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {createServer} from 'node:net';
import {get} from 'node:http';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {fixtureNames,linuxCleanupScript,linuxRuntimeCommandEnvironment,productionContainerReadScript,parseProductionContainerSnapshot,sameProductionContainers} from './verify-linux-runtime.mjs';

const label='uk.co.jintao.reader-linux-fixture',host='reader-host.example.invalid',port=5589;
const q=value=>"'"+String(value).replaceAll("'","'\\''")+"'";
const check=(value,code)=>{if(!value)throw new Error('Linux network diagnostic guard failed: '+code);};
async function remote(script,timeout=30000){
  return new Promise((yes,no)=>{
    const child=spawn('ssh',['-T','-o','BatchMode=yes','-o','ConnectTimeout=10',host,'sh -s'],{env:linuxRuntimeCommandEnvironment(),windowsHide:true,stdio:['pipe','pipe','pipe']});let out='',done=false;
    const timer=setTimeout(()=>{child.kill();finish(false);},timeout);
    function finish(ok){if(done)return;done=true;clearTimeout(timer);ok?yes(out.trim()):no(new Error('Read-only or exact-fixture SSH diagnostic step failed.'));}
    child.stdout.on('data',b=>out+=b);child.stderr.on('data',()=>{});child.on('error',()=>finish(false));child.on('close',code=>finish(code===0));child.stdin.on('error',()=>{});child.stdin.end('set -eu\n'+script+'\n');
  });
}
export async function nodeHttpNonceProbe(localPort,expected){
  return new Promise(resolve=>{
    let settled=false;const finish=result=>{if(!settled){settled=true;resolve(result);}};
    const req=get({hostname:'127.0.0.1',port:localPort,path:'/probe',agent:false,timeout:2000},res=>{let body='';res.on('data',b=>{body+=b;if(body.length>500)req.destroy();});res.on('end',()=>finish({ok:res.statusCode===200&&body===expected,status:res.statusCode,nonceMatched:body===expected}));res.on('error',()=>finish({ok:false,errorCode:'response_error'}));});
    req.on('timeout',()=>req.destroy(new Error('probe_timeout')));req.on('error',error=>finish({ok:false,errorCode:typeof error.code==='string'?error.code:'probe_timeout_or_error'}));
  });
}
async function freePort(){const server=createServer();await new Promise((yes,no)=>{server.once('error',no);server.listen(0,'127.0.0.1',yes);});const selected=server.address().port;await new Promise((yes,no)=>server.close(e=>e?no(e):yes()));return selected;}
async function closeTunnel(child){if(!child||child.exitCode!==null||child.signalCode)return;child.kill();await new Promise((yes,no)=>{const timer=setTimeout(()=>no(new Error('Diagnostic tunnel did not stop.')),4000);child.once('close',()=>{clearTimeout(timer);yes();});});}
async function runNetworkMode(internal){
  const names=fixtureNames(randomBytes(12).toString('hex')),nonce='reader-network-probe:'+names.id;let tunnel,attempted=false,report;
  process.stderr.write(JSON.stringify({phase:'network_probe_scope',fixtureId:names.id,root:names.root,internal,port,memoryMiB:128,cpu:.2})+'\n');
  try{
    attempted=true;
    const server='require("node:http").createServer((req,res)=>{res.setHeader("content-type","text/plain");res.end('+JSON.stringify(nonce)+')}).listen(3000,"0.0.0.0")';
    await remote(`test "$(docker info --format '{{.OSType}}')" = linux
if test -n "$(ss -H -ltn 'sport = :${port}')"; then exit 31; fi
test ! -e ${q(names.root)}
umask 077; mkdir ${q(names.root)}
printf '%s\n' ${q('reader-linux-runtime-remote-v1:'+names.id)} > ${q(names.root+'/.reader-linux-runtime-fixture')}
docker network create ${internal?'--internal ':''}--label ${q(label+'='+names.id)} ${q(names.network)} >/dev/null
docker run --pull=never -d --name ${q(names.web)} --label ${q(label+'='+names.id)} --network ${q(names.network)} --cpus=.2 --memory=128m --memory-swap=128m --pids-limit=64 --security-opt=no-new-privileges --user 1000:1000 --read-only --tmpfs=/tmp:rw,nosuid,size=16777216 --publish 127.0.0.1:${port}:3000 node:22-alpine node -e ${q(server)} >/dev/null
test "$(docker inspect --format ${q('{{index .Config.Labels "'+label+'"}}')} ${q(names.web)})" = ${q(names.id)}
ready=0; for attempt in $(seq 1 20); do if docker exec ${q(names.web)} node -e ${q('require("node:http").get("http://127.0.0.1:3000/probe",r=>{r.resume();process.exit(r.statusCode===200?0:1)}).on("error",()=>process.exit(1))')} >/dev/null 2>&1; then ready=1; break; fi; sleep 1; done; test "$ready" = 1`,60000);
    const remoteResult=JSON.parse(await remote(`python3 - <<'READER_NETWORK_PROBE_PY'
import http.client,json
result={}
try:
    connection=http.client.HTTPConnection('127.0.0.1',${port},timeout=3); connection.request('GET','/probe'); response=connection.getresponse(); body=response.read(500).decode('utf-8'); connection.close()
    result={'ok':response.status==200 and body==${JSON.stringify(nonce)},'status':response.status,'nonceMatched':body==${JSON.stringify(nonce)}}
except Exception as error: result={'ok':False,'errorClass':type(error).__name__}
print(json.dumps(result))
READER_NETWORK_PROBE_PY`));
    const actual=JSON.parse(await remote('docker inspect --format '+q('{"image":{{json .Image}},"memory":{{.HostConfig.Memory}},"memorySwap":{{.HostConfig.MemorySwap}},"cpuNano":{{.HostConfig.NanoCpus}},"ports":{{json .NetworkSettings.Ports}},"configuredPorts":{{json .HostConfig.PortBindings}}}')+' '+q(names.web)));
    check(actual.memory===128*1024*1024&&actual.memorySwap===actual.memory&&actual.cpuNano===200000000,'actual_probe_limits');
    const localPort=await freePort();tunnel=spawn('ssh',['-v','-N','-o','BatchMode=yes','-o','ConnectTimeout=10','-o','ExitOnForwardFailure=yes','-L','127.0.0.1:'+localPort+':127.0.0.1:'+port,host],{env:linuxRuntimeCommandEnvironment(),windowsHide:true,stdio:['ignore','pipe','pipe']});let errors='';tunnel.stderr.on('data',b=>errors+=b);tunnel.stdout.on('data',()=>{});tunnel.on('error',()=>{});
    let localResult={ok:false,errorCode:'not_started'};for(let attempt=0;attempt<60;attempt++){localResult=await nodeHttpNonceProbe(localPort,nonce);if(localResult.ok)break;if(tunnel.exitCode!==null||tunnel.signalCode)break;await new Promise(r=>setTimeout(r,250));}
    report={fixtureId:names.id,networkInternal:internal,remoteHostHttp:remoteResult,sshTunnelNodeHttp:localResult,sshChannel:{administrativelyProhibited:/administratively prohibited/i.test(errors),connectionRefused:/Connection refused/i.test(errors),listeningSeen:/Local forwarding listening/i.test(errors),authenticatedSeen:/Authenticated to /i.test(errors),exitCode:tunnel.exitCode,stderrBytes:errors.length},actual,cleanupSucceeded:false};
  }finally{
    await closeTunnel(tunnel);if(attempted)await remote(linuxCleanupScript(names),60000);if(report)report.cleanupSucceeded=true;
    process.stderr.write(JSON.stringify({phase:'network_probe_cleaned',fixtureId:names.id,root:names.root})+'\n');
  }
  return report;
}
export async function diagnoseLinuxLoopback(normalOnly=false){
  const before=parseProductionContainerSnapshot(await remote(productionContainerReadScript()));let after,internal,normal;
  try{if(!normalOnly)internal=await runNetworkMode(true);if(normalOnly||!internal.remoteHostHttp.ok||!internal.sshTunnelNodeHttp.ok)normal=await runNetworkMode(false);}
  finally{after=parseProductionContainerSnapshot(await remote(productionContainerReadScript()));check(sameProductionContainers(before,after),'production_containers_unchanged');}
  return {diagnosticOnly:true,npmRun:false,productionDataUsed:false,platformWrites:0,internal,normal:normal||null,productionContainers:{before,after,unchanged:true},sshdChanged:false,firewallChanged:false};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  if(['--execute','--execute --normal-only'].includes(process.argv.slice(2).join(' ')))diagnoseLinuxLoopback(process.argv.includes('--normal-only')).then(result=>console.log(JSON.stringify(result,null,2))).catch(()=>{console.error('Linux network diagnostic failed; inspect its printed fixture ID and exact cleanup before retrying.');process.exitCode=1;});
  else if(process.argv.length===2)console.log(JSON.stringify({mode:'plan-only',host,port,memoryMiB:128,cpu:.2,npmRun:false,steps:['Fresh exact marked fixture only','Internal bridge nonce HTTP probe from container/host and local SSH-forward Node HTTP','Normal dedicated bridge contrast only if internal fails','Exact label/marker cleanup and unchanged production container identity']},null,2));
  else{console.error('Only an explicit --execute is accepted.');process.exitCode=1;}
}
