/** One synthetic PostgreSQL fixture on a private internal network; never connects to Reader. */
import {spawnSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';

const label='reader.clone-password-fixture',nonce=randomBytes(16).toString('hex');
const name='reader-clone-password-'+nonce,network='reader-clone-password-net-'+nonce,password='synthetic-fixture-password-20261030';
let id='',networkId='';
function call(args,input,timeout=30000){
 const result=spawnSync('docker',args,{input,encoding:'utf8',timeout,windowsHide:true,maxBuffer:65536});
 if(result.error)throw result.error;return result;
}
function check(condition){if(!condition)throw new Error('fixture_refused');}
const script=`IFS= read -r PGPASSWORD || exit 81; export PGPASSWORD; export PGPORT=5432 PGUSER=reader PGDATABASE=reader PGCONNECT_TIMEOUT=5 LANG=C LC_ALL=C; exec /usr/local/bin/psql -XAt --set ON_ERROR_STOP=1 --command "SELECT (pg_catalog.pg_control_system()).system_identifier::text || ':' || (SELECT oid::text FROM pg_catalog.pg_database WHERE datname=current_database())"`;
try{
 const net=call(['network','create','--internal','--label',label+'='+nonce,network]);
 check(net.status===0&&/^[a-f0-9]{64}\s*$/.test(net.stdout));networkId=net.stdout.trim();
 const create=call(['create','--name',name,'--label',label+'='+nonce,'--network',network,'--memory','256m','--memory-swap','256m','--cpus','0.5',
  '--tmpfs','/var/lib/postgresql/data:rw,nosuid,size=128m','--env','POSTGRES_USER=reader','--env','POSTGRES_DB=reader',
  '--env','POSTGRES_PASSWORD='+password,'--env','POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256 --auth-local=trust','postgres:16-alpine']);
 check(create.status===0&&/^[a-f0-9]{64}\s*$/.test(create.stdout));id=create.stdout.trim();
 check(call(['start',id]).status===0);
 const address=call(['inspect','--format','{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}',id]);
 const host=address.stdout.trim();check(address.status===0&&/^(?:[0-9]{1,3}\.){3}[0-9]{1,3}$/.test(host)&&!host.startsWith('127.'));
 const deadline=Date.now()+120000;let ready=false;
 while(Date.now()<deadline){
  const pg=call(['exec','--user','70:70',id,'/usr/local/bin/pg_isready','-h',host,'-U','reader','-d','reader'],undefined,10000);
  if(pg.status===0){ready=true;break;}
  const state=call(['inspect','--format','{{.State.Running}}',id]);check(state.status===0&&state.stdout.trim()==='true');
  await new Promise(done=>setTimeout(done,1000));
 }
 check(ready);
 const args=['exec','--interactive','--user','70:70','--env','PGHOST='+host,id,'/bin/sh','-c',script];
 const valid=call(args,password+'\n');
 check(valid.status===0&&/^[1-9][0-9]*:[1-9][0-9]*\s*$/.test(valid.stdout));
 const invalid=call(args,'synthetic-wrong-password\n');
 check(invalid.status!==0&&invalid.stderr.includes('password authentication failed for user "reader"'));
 process.stdout.write('Synthetic PG password positive/negative probes passed.\n');
}finally{
 if(id){
  const ownership=call(['inspect','--format','{{.Id}} {{index .Config.Labels "'+label+'"}}',id]);
  if(ownership.status===0&&ownership.stdout.trim()===id+' '+nonce){
   const removed=call(['rm','--force',id]);check(removed.status===0);
  }else throw new Error('fixture_identity_changed_retained');
 }
 if(networkId){
  const ownership=call(['network','inspect','--format','{{.Id}} {{index .Labels "'+label+'"}}',networkId]);
  if(ownership.status===0&&ownership.stdout.trim()===networkId+' '+nonce){
   const removed=call(['network','rm',networkId]);check(removed.status===0);
  }else throw new Error('fixture_network_identity_changed_retained');
 }
}
