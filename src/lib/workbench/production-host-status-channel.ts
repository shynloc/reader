/** Client for the fixed, non-authorizing host status channel. It cannot mint a
 * gate or release a fence. The host must pin SO_PEERCRED, PID and cgroup; root
 * must independently provision the socket mount and control its ACLs. */
import {randomBytes} from 'node:crypto';
import {lstat,realpath} from 'node:fs/promises';
import {createConnection,type Socket} from 'node:net';

const PATH='/run/reader-release-control/control.sock';
const HASH=/^[a-f0-9]{64}$/,LIMIT=8192;
export class ProductionHostChannelError extends Error{readonly code='host_channel_unavailable';constructor(){super('Host control channel unavailable, invalid or unconfigured.');this.name='ProductionHostChannelError';}}
const fail=():never=>{throw new ProductionHostChannelError();};
async function checkPath(){
  if(process.platform!=='linux'||typeof process.getuid!=='function'||typeof process.getgid!=='function'||process.getuid()!==100||process.getgid()!==101)fail();
  const root=await lstat('/run'),dir=await lstat('/run/reader-release-control'),sock=await lstat(PATH);
  if(!root.isDirectory()||root.isSymbolicLink()||root.uid!==0||(root.mode&0o022)!==0||
     !dir.isDirectory()||dir.isSymbolicLink()||dir.uid!==0||dir.gid!==101||(dir.mode&0o777)!==0o750||
     !sock.isSocket()||sock.isSymbolicLink()||sock.uid!==0||sock.gid!==101||(sock.mode&0o777)!==0o660||await realpath(PATH)!==PATH)fail();
  return {root:{dev:root.dev,ino:root.ino},dir:{dev:dir.dev,ino:dir.ino},sock:{dev:sock.dev,ino:sock.ino}};
}
export type HostChannelStatus={status:'physical_fence_unconfigured';mayCommit:false;mayRelease:false};
export class ProductionHostStatusChannel{
  private sequence=0;private buffer=Buffer.alloc(0);private waiting=false;private closed=false;
  // Keep these listeners installed between exchanges as well: an asynchronous
  // host disconnect must invalidate the channel even when no request is active,
  // and a socket error must never become an unhandled process error.
  private readonly socketFailed=()=>{this.closed=true;};
  private constructor(private readonly socket:Socket,private readonly profile:string,private readonly generation:string,private readonly ids:Awaited<ReturnType<typeof checkPath>>){
    socket.on('error',this.socketFailed);socket.once('close',this.socketFailed);
  }
  static async open(profile:string,generation:string):Promise<ProductionHostStatusChannel>{
    if(!HASH.test(profile)||!HASH.test(generation))fail();
    try{const ids=await checkPath(),socket=await new Promise<Socket>((resolve,reject)=>{const candidate=createConnection(PATH);const timeout=setTimeout(()=>{candidate.destroy();reject(new Error());},5000);candidate.once('connect',()=>{clearTimeout(timeout);resolve(candidate);});candidate.once('error',()=>{clearTimeout(timeout);reject(new Error());});});
      const after=await checkPath();if(JSON.stringify(ids)!==JSON.stringify(after)){socket.destroy();fail();}
      const channel=new ProductionHostStatusChannel(socket,profile,generation,ids);await channel.exchange('hello');return channel;
    }catch{return fail();}
  }
  private async exchange(operation:'hello'|'status'):Promise<HostChannelStatus>{
    if(this.closed||this.waiting||operation!==(this.sequence===0?'hello':'status'))fail();this.waiting=true;
    try{
      if(JSON.stringify(await checkPath())!==JSON.stringify(this.ids))fail();
      const sequence=this.sequence+1,nonce=randomBytes(32).toString('hex'),request={format:'reader-host-control-request/1',sequence,nonce,operation,profileSha256:this.profile,generation:this.generation};
      const payload=Buffer.from(JSON.stringify(request));if(payload.length>LIMIT)fail();const frame=Buffer.alloc(4+payload.length);frame.writeUInt32BE(payload.length,0);payload.copy(frame,4);
      const response=await new Promise<Buffer>((resolve,reject)=>{const cleanup=()=>{clearTimeout(timer);this.socket.off('data',onData);this.socket.off('error',onError);this.socket.off('close',onClose);};const onError=()=>{cleanup();reject(new Error());};const onClose=()=>{cleanup();reject(new Error());};const onData=(chunk:Buffer)=>{this.buffer=Buffer.concat([this.buffer,chunk]);if(this.buffer.length>LIMIT+4){onError();return;}if(this.buffer.length<4)return;const length=this.buffer.readUInt32BE(0);if(!length||length>LIMIT){onError();return;}if(this.buffer.length<length+4)return;if(this.buffer.length!==length+4){onError();return;}const body=this.buffer.subarray(4);this.buffer=Buffer.alloc(0);cleanup();resolve(body);};const timer=setTimeout(onError,5000);this.socket.on('data',onData);this.socket.once('error',onError);this.socket.once('close',onClose);this.socket.write(frame);});
      const value=JSON.parse(response.toString('utf8')) as Record<string,unknown>,keys=['format','sequence','nonce','profileSha256','generation','status','mayCommit','mayRelease'];
      if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==keys.length||keys.some(key=>!Object.hasOwn(value,key))||value.format!=='reader-host-control-response/1'||value.sequence!==sequence||value.nonce!==nonce||value.profileSha256!==this.profile||value.generation!==this.generation||value.status!=='physical_fence_unconfigured'||value.mayCommit!==false||value.mayRelease!==false)fail();
      if(this.closed||this.socket.destroyed||JSON.stringify(await checkPath())!==JSON.stringify(this.ids))fail();this.sequence=sequence;return {status:'physical_fence_unconfigured',mayCommit:false,mayRelease:false};
    }catch{this.close();return fail();}finally{this.waiting=false;}
  }
  async status(){return this.exchange('status');}
  close(){this.closed=true;if(!this.socket.destroyed)this.socket.destroy();}
}

/** Independent production-control protocol. The host endpoint must validate the
 * runner peer and hold an independently enforced native gate for this entire
 * connection. The existing diagnostic endpoint deliberately cannot answer it.
 * The channel itself does not authorize an operation or a COMMIT. */
export class ProductionHostGateChannel{
  private sequence=0;private buffer=Buffer.alloc(0);private waiting=false;private closed=false;
  private readonly socketFailed=()=>{this.closed=true;};
  private constructor(private readonly socket:Socket,readonly profile:string,readonly generation:string,private readonly ids:Awaited<ReturnType<typeof checkPath>>){
    socket.on('error',this.socketFailed);socket.once('close',this.socketFailed);
  }
  static async open(profile:string,generation:string):Promise<ProductionHostGateChannel>{
    if(!HASH.test(profile)||!HASH.test(generation))return fail();
    let channel:ProductionHostGateChannel|undefined;
    try{
      const ids=await checkPath();
      const socket=await new Promise<Socket>((resolve,reject)=>{const candidate=createConnection(PATH);const timer=setTimeout(()=>{candidate.destroy();reject(new Error());},5000);candidate.once('connect',()=>{clearTimeout(timer);resolve(candidate);});candidate.once('error',()=>{clearTimeout(timer);reject(new Error());});});
      channel=new ProductionHostGateChannel(socket,profile,generation,ids);
      if(JSON.stringify(await checkPath())!==JSON.stringify(ids))fail();
      await channel.exchange('hello');return channel;
    }catch{channel?.close();return fail();}
  }
  private async exchange(operation:'hello'|'status'|'finish'):Promise<void>{
    if(this.closed||this.socket.destroyed||this.waiting||(this.sequence===0?operation!=='hello':operation==='hello'))fail();
    this.waiting=true;
    try{
      if(JSON.stringify(await checkPath())!==JSON.stringify(this.ids))fail();
      const sequence=this.sequence+1,nonce=randomBytes(32).toString('hex');
      const payload=Buffer.from(JSON.stringify({format:'reader-host-gate-request/1',sequence,nonce,operation,profileSha256:this.profile,generation:this.generation}));
      if(payload.length>LIMIT)fail();const frame=Buffer.alloc(4+payload.length);frame.writeUInt32BE(payload.length);payload.copy(frame,4);
      const response=await new Promise<Buffer>((resolve,reject)=>{
        const cleanup=()=>{clearTimeout(timer);this.socket.off('data',onData);this.socket.off('error',onError);this.socket.off('close',onClose);};
        const onError=()=>{cleanup();reject(new Error());},onClose=()=>{cleanup();reject(new Error());};
        const onData=(chunk:Buffer)=>{this.buffer=Buffer.concat([this.buffer,chunk]);if(this.buffer.length>LIMIT+4){onError();return;}if(this.buffer.length<4)return;const length=this.buffer.readUInt32BE(0);if(!length||length>LIMIT){onError();return;}if(this.buffer.length<length+4)return;if(this.buffer.length!==length+4){onError();return;}const result=this.buffer.subarray(4);this.buffer=Buffer.alloc(0);cleanup();resolve(result);};
        const timer=setTimeout(onError,60000);this.socket.on('data',onData);this.socket.once('error',onError);this.socket.once('close',onClose);this.socket.write(frame);
      });
      const value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(response)) as Record<string,unknown>;
      const keys=['format','sequence','nonce','profileSha256','generation','status','mayCommit','mayRelease'];
      if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==keys.length||keys.some(key=>!Object.hasOwn(value,key))||value.format!=='reader-host-gate-response/1'||value.sequence!==sequence||value.nonce!==nonce||value.profileSha256!==this.profile||value.generation!==this.generation||value.status!=='fence_held'||value.mayCommit!==false||value.mayRelease!==false)fail();
      if(this.closed||this.socket.destroyed||JSON.stringify(await checkPath())!==JSON.stringify(this.ids))fail();this.sequence=sequence;
    }catch{this.close();return fail();}finally{this.waiting=false;}
  }
  async assertHeld(){await this.exchange('status');}
  async finish(){try{await this.exchange('finish');}finally{this.close();}}
  close(){this.closed=true;if(!this.socket.destroyed)this.socket.destroy();}
}
