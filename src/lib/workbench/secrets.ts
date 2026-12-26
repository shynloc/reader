import { createCipheriv,createDecipheriv,createHash,randomBytes } from 'node:crypto';
import { WorkbenchError } from './errors';
import type { RecordData } from './types';
const secretName=/^((?:x[-_]?(?:goog[-_]?)?)?api[_-]?key|(?:x[-_]?auth[-_]?)?token|access[_-]?token|refresh[_-]?token|bearer[_-]?token|client[_-]?secret|secret[_-]?key|password|(?:proxy[-_]?)?authorization|secret)$/i;
function masterKey(){
  const value=process.env.WB_MASTER_KEY||'';
  if(value.length<32)throw new WorkbenchError(503,'请先配置服务端 WB_MASTER_KEY，密钥不会以明文保存。','encryption_not_configured');
  return createHash('sha256').update(value).digest();
}
export function encryptSecrets(secrets:Record<string,string>){
  const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',masterKey(),iv);
  const body=Buffer.concat([cipher.update(JSON.stringify(secrets),'utf8'),cipher.final()]);
  return ['v1',iv.toString('base64url'),cipher.getAuthTag().toString('base64url'),body.toString('base64url')].join('.');
}
export function decryptSecrets(encrypted:string):Record<string,string>{
  try{const [version,iv,tag,body]=encrypted.split('.');if(version!=='v1')throw 0;
    const decipher=createDecipheriv('aes-256-gcm',masterKey(),Buffer.from(iv,'base64url'));decipher.setAuthTag(Buffer.from(tag,'base64url'));
    return JSON.parse(Buffer.concat([decipher.update(Buffer.from(body,'base64url')),decipher.final()]).toString('utf8'));
  }catch(error){if(error instanceof WorkbenchError)throw error;throw new WorkbenchError(503,'服务端无法解密此连接配置，请检查主密钥。','decryption_failed');}
}
export function separateSecrets(data:RecordData,explicit:unknown=undefined){
  const secrets:Record<string,string|null>=Object.create(null);
  const visit=(value:unknown,path:string,depth:number):unknown=>{
    if(depth>18)throw new WorkbenchError(400,'数据嵌套过深。','invalid_data');
    if(value===null||typeof value==='string'||typeof value==='boolean'||typeof value==='number')return value;
    if(Array.isArray(value)){if(value.length>10000)throw new WorkbenchError(400,'数据条目过多。','invalid_data');return value.map((item,index)=>visit(item,path?`${path}.${index}`:String(index),depth+1));}
    if(!value||typeof value!=='object')throw new WorkbenchError(400,'只支持 JSON 数据。','invalid_data');
    const clean:Record<string,unknown>=Object.create(null);
    for(const [key,item]of Object.entries(value)){
      if(['__proto__','constructor','prototype'].includes(key))throw new WorkbenchError(400,'数据字段无效。','invalid_data');
      const next=path?`${path}.${key}`:key;
      if(secretName.test(key)){
        if(item!==null&&typeof item!=='string')throw new WorkbenchError(400,'连接密钥必须为文本。','invalid_secret');
        if(typeof item==='string'&&(/^[*•●]+$/.test(item)||item.length>30000))throw new WorkbenchError(400,'请填写实际密钥或省略此字段。','invalid_secret');
        secrets[next]=item as string|null;
      }else clean[key]=visit(item,next,depth+1);
    }
    return clean;
  };
  const clean=visit(data,'',0) as RecordData;
  if(explicit!==undefined){
    if(!explicit||typeof explicit!=='object'||Array.isArray(explicit))throw new WorkbenchError(400,'secrets 必须是对象。','invalid_secret');
    for(const [key,value]of Object.entries(explicit)){
      if(!/^[a-zA-Z0-9_.-]{1,150}$/.test(key)||['__proto__','constructor','prototype'].includes(key)||(typeof value!=='string'&&value!==null)||(typeof value==='string'&&value.length>30000))throw new WorkbenchError(400,'密钥字段无效。','invalid_secret');
      secrets[key]=value as string|null;
    }
  }
  return {data:clean,secrets};
}
