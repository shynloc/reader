import {lookup} from 'node:dns/promises';
import {isIP} from 'node:net';
import {request as httpsRequest} from 'node:https';
import {request as httpRequest} from 'node:http';
import {gunzipSync,inflateSync} from 'node:zlib';
import {WorkbenchError} from './errors';
export function publicAddress(address:string):boolean{
 if(isIP(address)===4){const [a,b,c]=address.split('.').map(Number);return !(a===0||a===10||a===127||a>=224||(a===169&&b===254)||(a===172&&b>=16&&b<=31)||(a===192&&(b===168||(b===0&&(c===0||c===2))))||(a===100&&b>=64&&b<=127)||(a===198&&(b===18||b===19||(b===51&&c===100)))||(a===203&&b===0&&c===113));}
 if(isIP(address)===6){const [left,right='']=address.toLowerCase().split('::');const a=left.split(':').filter(Boolean),b=right.split(':').filter(Boolean);const words=[...a,...Array(Math.max(0,8-a.length-b.length)).fill('0'),...b].map(x=>parseInt(x,16));return words[0]>=0x2000&&words[0]<0x4000&&words[0]!==0x2002&&words[0]!==0x3fff&&!(words[0]===0x2001&&(words[1]<0x200||words[1]===0xdb8));}
 return false;
}
export async function publicText(input:string,hops=0,deadline=Date.now()+30000):Promise<string>{
 if(Date.now()>=deadline)throw new WorkbenchError(504,'订阅采集超过总时限。');
 let url:URL;try{url=new URL(input);}catch{throw new WorkbenchError(400,'请输入有效的订阅地址。');}
 if(!['https:','http:'].includes(url.protocol)||url.username||url.password||hops>4)throw new WorkbenchError(400,'订阅地址或重定向无效。');
 const hostname=url.hostname.replace(/^\[|\]$/g,'');
 const addresses=await lookup(hostname,{all:true,verbatim:true}).catch(()=>{throw new WorkbenchError(502,'无法解析订阅来源域名。');});
 if(!addresses.length||addresses.some(a=>!publicAddress(a.address)))throw new WorkbenchError(400,'RSS 来源必须是公开互联网地址。','private_feed_address');
 // Pin the already validated address to prevent a second DNS resolution/rebinding.
 const selected=addresses[0],limit=3_000_000;
 return new Promise<string>((resolve,reject)=>{
  const req=(url.protocol==='https:'?httpsRequest:httpRequest)(url,{headers:{'User-Agent':'ReaderWorkbench/1.0 RSS','Accept':'application/rss+xml, application/atom+xml, application/xml, text/xml'},lookup:(_host,options:any,cb:any)=>options.all?cb(null,[selected]):cb(null,selected.address,selected.family),timeout:15000},res=>{
   if(res.statusCode&&[301,302,303,307,308].includes(res.statusCode)&&res.headers.location){res.resume();publicText(new URL(res.headers.location,url).href,hops+1,deadline).then(resolve,reject);return;}
   if(!res.statusCode||res.statusCode<200||res.statusCode>=300){res.resume();reject(new WorkbenchError(502,'订阅源返回 HTTP '+res.statusCode));return;}
   const chunks:Buffer[]=[];let length=0;
   res.on('data',(chunk:Buffer)=>{length+=chunk.length;if(length>limit){req.destroy();reject(new WorkbenchError(413,'订阅源超过3MB限制。'));}else chunks.push(chunk);});
   res.on('end',()=>{try{let bytes=Buffer.concat(chunks);if(res.headers['content-encoding']==='gzip')bytes=gunzipSync(bytes,{maxOutputLength:limit});if(res.headers['content-encoding']==='deflate')bytes=inflateSync(bytes,{maxOutputLength:limit});resolve(bytes.toString('utf8'));}catch{reject(new WorkbenchError(502,'无法解压或读取订阅源。'));}});
   res.on('error',()=>reject(new WorkbenchError(502,'读取订阅源中断。')));
  });
  const timer=setTimeout(()=>{req.destroy();reject(new WorkbenchError(504,'订阅采集超过总时限。'));},Math.max(1,deadline-Date.now()));
  req.on('close',()=>clearTimeout(timer));req.on('timeout',()=>req.destroy(new Error('timeout')));req.on('error',()=>reject(new WorkbenchError(502,'连接订阅源失败或超时。')));req.end();
 });
}
