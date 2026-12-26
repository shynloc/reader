/** Read-only status runner. This process never connects to PostgreSQL, mutates
 * media, mints an execution permit or requests release. A production gate is
 * deliberately unavailable; the host must bind this peer to a reviewed image. */
'use strict';
const fs=require('node:fs');
const net=require('node:net');
const crypto=require('node:crypto');
const root='/run/reader-release-control',socketPath=root+'/control.sock',configPath=root+'/client.json';
const hash=/^[a-f0-9]{64}$/;
function fail(){throw new Error('Host status unavailable.');}
function checkPath(){
  if(process.platform!=='linux'||process.getuid?.()!==100||process.getgid?.()!==101)fail();
  const run=fs.lstatSync('/run'),dir=fs.lstatSync(root),sock=fs.lstatSync(socketPath),conf=fs.lstatSync(configPath);
  if(!run.isDirectory()||run.isSymbolicLink()||run.uid!==0||(run.mode&0o022)||!dir.isDirectory()||dir.isSymbolicLink()||dir.uid!==0||dir.gid!==101||(dir.mode&0o777)!==0o750||!sock.isSocket()||sock.isSymbolicLink()||sock.uid!==0||sock.gid!==101||(sock.mode&0o777)!==0o660||!conf.isFile()||conf.isSymbolicLink()||conf.uid!==0||conf.gid!==0||(conf.mode&0o777)!==0o644||conf.nlink!==1||conf.size<1||conf.size>1024||fs.realpathSync(socketPath)!==socketPath||fs.realpathSync(configPath)!==configPath)fail();
  return [run.dev,run.ino,dir.dev,dir.ino,sock.dev,sock.ino,conf.dev,conf.ino,conf.size,conf.mtimeMs,conf.ctimeMs];
}
function config(){
  const pin=checkPath();const value=JSON.parse(fs.readFileSync(configPath,'utf8'));
  if(!value||Object.keys(value).sort().join(',')!=='generation,profileSha256'||!hash.test(value.generation)||!hash.test(value.profileSha256)||JSON.stringify(pin)!==JSON.stringify(checkPath()))fail();
  return {pin,...value};
}
async function request(socket,sequence,operation,state){
  const nonce=crypto.randomBytes(32).toString('hex'),message={format:'reader-host-control-request/1',sequence,nonce,operation,profileSha256:state.profileSha256,generation:state.generation},body=Buffer.from(JSON.stringify(message)),frame=Buffer.alloc(4+body.length);frame.writeUInt32BE(body.length,0);body.copy(frame,4);
  return await new Promise((resolve,reject)=>{let data=Buffer.alloc(0);const timer=setTimeout(()=>finish(new Error()),5000);function finish(err,value){clearTimeout(timer);socket.off('data',onData);socket.off('error',onError);socket.off('close',onClose);err?reject(err):resolve(value);}function onError(){finish(new Error());}function onClose(){finish(new Error());}function onData(chunk){data=Buffer.concat([data,chunk]);if(data.length>8196)return finish(new Error());if(data.length<4)return;const n=data.readUInt32BE(0);if(!n||n>8192)return finish(new Error());if(data.length<n+4)return;if(data.length!==n+4)return finish(new Error());let result;try{result=JSON.parse(data.subarray(4).toString('utf8'));}catch{return finish(new Error());}const keys=['format','sequence','nonce','profileSha256','generation','status','mayCommit','mayRelease'];if(!result||Object.keys(result).length!==keys.length||keys.some(key=>!Object.hasOwn(result,key))||result.format!=='reader-host-control-response/1'||result.sequence!==sequence||result.nonce!==nonce||result.profileSha256!==state.profileSha256||result.generation!==state.generation||result.status!=='physical_fence_unconfigured'||result.mayCommit!==false||result.mayRelease!==false)return finish(new Error());finish(null,result);}socket.on('data',onData);socket.once('error',onError);socket.once('close',onClose);socket.write(frame);});
}
(async()=>{const state=config(),socket=net.createConnection(socketPath);try{await new Promise((resolve,reject)=>{const timer=setTimeout(()=>{socket.destroy();reject(new Error());},5000);socket.once('connect',()=>{clearTimeout(timer);resolve();});socket.once('error',()=>{clearTimeout(timer);reject(new Error());});});if(JSON.stringify(state.pin)!==JSON.stringify(checkPath()))fail();await request(socket,1,'hello',state);await request(socket,2,'status',state);if(JSON.stringify(state.pin)!==JSON.stringify(checkPath()))fail();process.stdout.write('Host status channel connected; production gate remains unavailable.\n');}finally{socket.destroy();}})().catch(()=>{process.stderr.write('Host status unavailable.\n');process.exitCode=1;});
