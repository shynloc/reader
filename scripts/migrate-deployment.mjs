import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const execute=promisify(execFile);
export const deploymentMigrations=[{stage:'reader',script:'scripts/migrate.mjs'},{stage:'workbench',script:'scripts/migrate-workbench.mjs'}];
export class DeploymentMigrationFailed extends Error{
  constructor(stage){super('Deployment migration failed: '+stage+'. Web must remain stopped.');this.name='DeploymentMigrationFailed';this.code=stage+'_migration_failed';this.stage=stage;}
}
/** One-shot Compose gate. Child output is captured so a driver exception cannot expose credentials.
 * @param {{cwd?:string,env?:NodeJS.ProcessEnv,run?:(script:string)=>Promise<unknown>}} [options]
 */
export async function runDeploymentMigrations({cwd=process.cwd(),env=process.env,run}={}){
  const invoke=run||((script)=>execute(process.execPath,[script],{cwd,env,windowsHide:true,timeout:180_000,maxBuffer:128_000}));
  const completed=[];
  for(const migration of deploymentMigrations){
    try{await invoke(migration.script);completed.push(migration.stage);}
    catch{throw new DeploymentMigrationFailed(migration.stage);}
  }
  return {ok:true,completed};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  runDeploymentMigrations().then(result=>console.log('Deployment migrations completed: '+result.completed.join(' -> ')+'.'))
    .catch(error=>{console.error(error instanceof DeploymentMigrationFailed?error.message:'Deployment migrations failed. Web must remain stopped.');process.exitCode=1;});
}
