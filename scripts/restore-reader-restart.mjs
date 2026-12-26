/** Explicit early rollback only. The host independently refuses if source
 * freeze or traffic handoff has begun. No automatic recovery is attempted. */
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {resolve,join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {install,invoke,unsigned,signer} from './coordinate-clone-stage.mjs';
async function main(){
 if(process.argv.length!==3)throw Error('one local restore config required');
 const c=JSON.parse(readFileSync(process.argv[2],'utf8')),fields=['sshAlias','ownerKeyPath','ownerPublicKeySha256','restartPolicyPath'];
 if(!c||typeof c!=='object'||Object.keys(c).length!==fields.length||!fields.every(k=>typeof c[k]==='string'&&c[k])||!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(c.sshAlias)||!/^[a-f0-9]{64}$/.test(c.ownerPublicKeySha256))throw Error('invalid restore config');
 const bytes=readFileSync(c.restartPolicyPath),policy=JSON.parse(bytes),sha=createHash('sha256').update(bytes).digest('hex');
 if(policy.format!=='reader-restart-window-policy/1'||policy.ownerPublicKeySha256!==c.ownerPublicKeySha256||!/^[a-f0-9]{64}$/.test(policy.generation))throw Error('restart policy mismatch');
 const script=join(resolve(dirname(fileURLToPath(import.meta.url)),'..'),'scripts','sign-host-quarantine-review.mjs');
 const draft=await unsigned(script,['--prepare'],{scope:'restart-restore',generation:policy.generation,writerPolicySha256:sha,pgPolicySha256:sha,ownerPublicKeySha256:c.ownerPublicKeySha256});
 await install(c.sshAlias,'restart-restore-approval.json',await signer(script,['--sign'],draft,c.ownerKeyPath));
 const response=await invoke('ssh',['-T','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes',c.sshAlias,'python3 -I /usr/local/lib/reader-workbench/host_reader_source_entry.py --restore-restart-window'],Buffer.alloc(0));
 const result=JSON.parse(response.toString('utf8'));if(result?.format!=='reader-restart-restored/1'||result.webId!==policy.web.id)throw Error('restart restore unconfirmed');
 process.stdout.write(JSON.stringify(result)+'\n');
}
main().catch(e=>{process.stderr.write('Restart recovery stopped; preserve journal: '+e.message+'\n');process.exitCode=1;});
