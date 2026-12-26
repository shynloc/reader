/** Read-only Compose parsing against explicit fixture values. Never starts a container or reads .env. */
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
const execute=promisify(execFile),binary=process.platform==='win32'?'C:/Program Files/Docker/Docker/resources/bin/docker.exe':'docker';
const fixture={...process.env,POSTGRES_PASSWORD:'fixture-url-safe-db-secret',ADMIN_TOKEN:'fixture-existing-agent-token',WB_MASTER_KEY:'fixture-master-key-for-config-validation-only',WB_SETUP_TOKEN:'',WB_WORKER_DISABLED:'0',APP_URL:'https://fixture.example.invalid',APP_IMAGE:'reader-config-fixture',IMAGE_TAG:'fixture',APP_PORT:'5588',WB_HERMES_HEALTH_DIR:resolve(tmpdir()),WB_PUBLIC_HERMES_JOB_ID:'fixture-reader-job',NOTIFY_WEBHOOK_URL:'',NOTIFY_EMAIL_TO:'',SMTP_HOST:'',SMTP_PORT:'587',SMTP_SECURE:'',SMTP_USER:'',SMTP_PASSWORD:'',SMTP_FROM:''};
async function config(bridge=false,changes={},clone=false){
  const args=['compose','--env-file','.env.example','-f','docker-compose.yml',...(bridge?['-f','docker-compose.hermes-health.yml']:[]),...(clone?['-f','docker-compose.cutover-clone.yml']:[]),'config','--format','json'];
  try{const result=await execute(binary,args,{cwd:process.cwd(),env:{...fixture,...changes},timeout:10000,windowsHide:true,maxBuffer:1_000_000});return {ok:true,model:JSON.parse(result.stdout)};}
  catch{return {ok:false,model:null};}
}
async function main(){
  const base=await config(),bridge=await config(true),paused=await config(false,{WB_WORKER_DISABLED:'1'}),clone=await config(false,{READER_CUTOVER_PG_IMAGE:'postgres@sha256:'+ '1'.repeat(64),READER_CUTOVER_APP_IMAGE:'reader@sha256:'+ '2'.repeat(64),READER_CUTOVER_PG_VOLUME:'fixture-clone-pg',READER_CUTOVER_MEDIA_VOLUME:'fixture-clone-media'},true);if(!base.ok||!bridge.ok||!paused.ok||!clone.ok)throw new Error('Compose fixture parsing failed or exceeded 10 seconds; no service was started.');
  const mount=bridge.model.services.web.volumes.find(item=>item.target==='/run/reader-hermes');
  const volume=(model,service,target)=>model.services[service].volumes.find(item=>item.target===target)?.source;
  const report={baseConfigPassed:true,baseHasNoHermesEnvironment:!base.model.services.web.environment.WB_HERMES_HEALTH_FILE&&!base.model.services.web.environment.WB_PUBLIC_HERMES_JOB_ID,baseHasNoHermesMount:!base.model.services.web.volumes.some(item=>item.target==='/run/reader-hermes'),bridgeConfigPassed:true,bridgeReadOnly:mount?.read_only===true,bridgeDoesNotCreateHostPath:mount?.bind?.create_host_path===false,publicJobExplicit:bridge.model.services.web.environment.WB_PUBLIC_HERMES_JOB_ID==='fixture-reader-job',existingOwnerMayOmitSetupToken:base.model.services.web.environment.WB_SETUP_TOKEN==='',readerAgentTokenRequired:!(await config(false,{ADMIN_TOKEN:''})).ok,masterKeyRequired:!(await config(false,{WB_MASTER_KEY:''})).ok,bridgeJobSelectionRequired:!(await config(true,{WB_PUBLIC_HERMES_JOB_ID:''})).ok,bridgeDirectorySelectionRequired:!(await config(true,{WB_HERMES_HEALTH_DIR:''})).ok,mediaVolumePreserved:volume(base.model,'web','/app/var/media')===volume(bridge.model,'web','/app/var/media'),databaseVolumePreserved:volume(base.model,'postgres','/var/lib/postgresql/data')===volume(bridge.model,'postgres','/var/lib/postgresql/data'),webWaitsForSuccessfulMigrations:base.model.services.web.depends_on.migrate.condition==='service_completed_successfully',bothMigrationsEntrySelected:JSON.stringify(base.model.services.migrate.command)===JSON.stringify(['node','scripts/migrate-deployment.mjs'])};
  report.workbenchWorkerCanBePaused=base.model.services.web.environment.WB_WORKER_DISABLED==='0'&&paused.model.services.web.environment.WB_WORKER_DISABLED==='1';
  report.cloneUsesExternalNamedVolumes=clone.model.volumes.reader_pg.external===true&&clone.model.volumes.reader_pg.name==='fixture-clone-pg'&&clone.model.volumes.reader_media.external===true&&clone.model.volumes.reader_media.name==='fixture-clone-media';
  report.cloneUsesPinnedImagesAndPausedWorker=clone.model.services.postgres.image==='postgres@sha256:'+ '1'.repeat(64)&&clone.model.services.web.image==='reader@sha256:'+ '2'.repeat(64)&&clone.model.services.migrate.image===clone.model.services.web.image&&clone.model.services.web.environment.WB_WORKER_DISABLED==='1';
  report.cloneRequiresExplicitVolumes=!(await config(false,{READER_CUTOVER_PG_IMAGE:'postgres@sha256:'+ '1'.repeat(64),READER_CUTOVER_APP_IMAGE:'reader@sha256:'+ '2'.repeat(64),READER_CUTOVER_PG_VOLUME:'',READER_CUTOVER_MEDIA_VOLUME:'fixture-clone-media'},true)).ok;
  if(Object.values(report).some(value=>value!==true))throw new Error('A required deployment fixture invariant failed; no configuration or secret values are printed.');
  console.log(JSON.stringify({ok:true,...report,servicesStarted:false,filesystemChanged:false}));
}
main().catch(error=>{console.error(error instanceof Error?error.message:'Compose fixture check failed.');process.exitCode=1;});
