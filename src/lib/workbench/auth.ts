import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { query, withTransaction } from '../db';
import { clientIp, rateLimit } from '../rateLimit';
import { ensureWorkbenchSchema } from './schema';
import { WorkbenchError } from './errors';
import type { Actor, WBUser } from './types';
import { recordKinds } from './types';

const COOKIE='reader_wb_session';
const SESSION_SECONDS=60*60*24*14;
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
const derive=(password:string,salt:string)=>new Promise<Buffer>((resolve,reject)=>scrypt(password,salt,32,{N:16384,r:8,p:1,maxmem:64*1024*1024},(error,key)=>error?reject(error):resolve(key)));
// A pending transfer retains the original owner ID. The high-entropy code is
// supplied out of band, never stored or placed in a URL.
const CLAIM_PREFIX='reader-owner-claim-v1:';
const claimHash=(code:string)=>hash('reader-owner-claim-v1\0'+code);
const claimValid=(code:unknown,expected:string)=>typeof code==='string'&&/^[A-Za-z0-9_-]{43}$/.test(code)&&/^[a-f0-9]{64}$/.test(expected)&&timingSafeEqual(Buffer.from(claimHash(code),'hex'),Buffer.from(expected,'hex'));
const pendingClaim=(value:string)=>value.startsWith(CLAIM_PREFIX);

export function assertWriteOrigin(req:Request):void{
  const origin=req.headers.get('origin');
  let expected:string;
  try{expected=new URL(req.url).origin;}catch{throw new WorkbenchError(400,'无效请求来源。','invalid_origin');}
  const configured=process.env.APP_URL ? new URL(process.env.APP_URL).origin : expected;
  if(!origin||(origin!==expected&&origin!==configured))throw new WorkbenchError(403,'写入请求来源不匹配。','invalid_origin');
}
function throttle(req:Request,action:string,limit:number){
  const result=rateLimit(`wb:${action}:${clientIp(req)}`,limit,60_000);
  if(!result.ok)throw new WorkbenchError(429,'操作过于频繁，请稍后再试。','rate_limited',{retryAfter:result.retryAfterSec});
}
export function requireOwner(actor:Actor):void{if(actor.type!=='owner')throw new WorkbenchError(403,'此操作仅供所有者使用。','owner_required');}
export function assertScope(actor:Actor,scope:string):void{
  if(actor.type==='owner'||actor.scopes.includes(scope)||actor.scopes.includes('*'))return;
  throw new WorkbenchError(403,'客户端没有此操作权限。','insufficient_scope',{required:scope});
}
export async function isInitialized(){await ensureWorkbenchSchema();const result=await query('SELECT id FROM wb_users LIMIT 1');return result.rows.length>0;}
export async function registrationStatus(){
  await ensureWorkbenchSchema();const result=await query<{password_hash:string}>('SELECT password_hash FROM wb_users LIMIT 1');
  const row=result.rows[0];return {initialized:!!row,claimRequired:!!row&&pendingClaim(row.password_hash),setupCodeRequired:!row&&process.env.NODE_ENV==='production'};
}
export async function hashPassword(password:string){const salt=randomBytes(16).toString('hex');const key=await derive(password,salt);return `scrypt:16384:8:1:${salt}:${key.toString('hex')}`;}
export async function verifyPassword(password:string,stored:string){
  const [algorithm,n,r,p,salt,expected]=stored.split(':');
  if(algorithm!=='scrypt'||n!=='16384'||r!=='8'||p!=='1'||!salt||!/^[a-f0-9]{64}$/.test(expected||''))return false;
  const actual=await derive(password,salt);return timingSafeEqual(actual,Buffer.from(expected,'hex'));
}
function identity(body:Record<string,unknown>){
  const email=typeof body.email==='string'?body.email.trim().toLowerCase():'';
  const password=typeof body.password==='string'?body.password:'';
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||email.length>254||password.length<12||password.length>256)throw new WorkbenchError(400,'请输入有效邮箱和至少12位的密码。','invalid_credentials_input');
  return {email,password};
}
const actorFor=(user:WBUser):Actor=>({id:user.id,type:'owner',name:user.name,scopes:['*']});
export async function audit(actor:Actor,action:string,kind='',id='',details:Record<string,unknown>={}){
  await ensureWorkbenchSchema();await query('INSERT INTO wb_audit(id,actor_id,actor_type,actor_name,action,resource_kind,resource_id,details) VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb)',[randomUUID(),actor.id,actor.type,actor.name,action,kind,id,JSON.stringify(details)]);
}
export async function setupOwner(req:Request,body:Record<string,unknown>){
  assertWriteOrigin(req);throttle(req,'setup',5);await ensureWorkbenchSchema();
  const {email,password}=identity(body);const name=typeof body.name==='string'?body.name.trim().slice(0,100):'Owner';
  const initialUser={id:randomUUID(),email,name:name||'Owner'},passwordHash=await hashPassword(password),token=randomBytes(32).toString('base64url'),expiry=new Date(Date.now()+SESSION_SECONDS*1000);
  // The one-owner database constraint serializes competing first registrations.
  // The account, its first session and audit event commit together, so a failed
  // request cannot leave an initialized account without a usable session.
  let user=initialUser;
  try{await withTransaction(async client=>{
    const existing=await client.query('SELECT id,password_hash FROM wb_users WHERE owner_slot=1 FOR UPDATE');
    if(existing.rows.length){
      const row=existing.rows[0];
      if(!pendingClaim(row.password_hash))throw new WorkbenchError(409,'所有者已经初始化，请登录。','already_initialized');
      if(!claimValid(body.setupCode,row.password_hash.slice(CLAIM_PREFIX.length)))throw new WorkbenchError(403,'一次性注册授权码无效。','invalid_setup_code');
      user={id:row.id,email,name:initialUser.name};
      await client.query('UPDATE wb_users SET email=$1,name=$2,password_hash=$3 WHERE id=$4',[email,user.name,passwordHash,user.id]);
      await client.query('DELETE FROM wb_sessions WHERE user_id=$1',[user.id]);
    }else{
      if(process.env.NODE_ENV==='production'){
        const expected=process.env.WB_OWNER_SETUP_CODE_SHA256||'';
        if(!/^[a-f0-9]{64}$/.test(expected))throw new WorkbenchError(503,'管理员注册尚未配置授权码。','setup_unavailable');
        if(!claimValid(body.setupCode,expected))throw new WorkbenchError(403,'一次性注册授权码无效。','invalid_setup_code');
      }
      await client.query('INSERT INTO wb_users(id,email,name,password_hash) VALUES($1,$2,$3,$4)',[user.id,email,user.name,passwordHash]);
    }
    await client.query('INSERT INTO wb_sessions(token_hash,user_id,expires_at) VALUES($1,$2,$3)',[hash(token),user.id,expiry]);
    await client.query('INSERT INTO wb_audit(id,actor_id,actor_type,actor_name,action,resource_kind,resource_id,details) VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb)',[randomUUID(),user.id,'owner',user.name,existing.rows.length?'owner.reclaimed':'owner.initialized','','','{}']);
  });}
  catch(error){if((error as {code?:string}).code==='23505')throw new WorkbenchError(409,'所有者已经初始化，请登录。','already_initialized');throw error;}
  return {user,cookie:sessionCookie(req,token,SESSION_SECONDS)};
}
export async function loginOwner(req:Request,body:Record<string,unknown>){
  assertWriteOrigin(req);throttle(req,'login',8);await ensureWorkbenchSchema();
  const {email,password}=identity(body);const result=await query<{id:string;email:string;name:string;password_hash:string}>('SELECT id,email,name,password_hash FROM wb_users WHERE email=$1',[email]);
  const row=result.rows[0];
  // Perform a derivation for an unknown identity too; avoid an instant user-existence signal.
  const valid=row?await verifyPassword(password,row.password_hash):(await derive(password,'reader-unknown-identity'),false);
  if(!row||!valid)throw new WorkbenchError(401,'邮箱或密码不正确。','invalid_credentials');
  const user={id:row.id,email:row.email,name:row.name};return createSession(req,user,row.password_hash);
}
async function createSession(req:Request,user:WBUser,verifiedPasswordHash:string){
  const token=randomBytes(32).toString('base64url');const expiry=new Date(Date.now()+SESSION_SECONDS*1000);
  await withTransaction(async client=>{
    // Arming or completing a transfer may race a password derivation. Recheck
    // under the same row lock used by both operations before creating a session.
    const current=await client.query('SELECT password_hash FROM wb_users WHERE id=$1 FOR UPDATE',[user.id]);
    if(current.rows.length!==1||current.rows[0].password_hash!==verifiedPasswordHash||pendingClaim(current.rows[0].password_hash))throw new WorkbenchError(401,'邮箱或密码不正确。','invalid_credentials');
    await client.query('DELETE FROM wb_sessions WHERE expires_at<NOW()');
    await client.query('INSERT INTO wb_sessions(token_hash,user_id,expires_at) VALUES($1,$2,$3)',[hash(token),user.id,expiry]);
    await client.query('INSERT INTO wb_audit(id,actor_id,actor_type,actor_name,action,resource_kind,resource_id,details) VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb)',[randomUUID(),user.id,'owner',user.name,'session.login','','','{}']);
  });
  return {user,cookie:sessionCookie(req,token,SESSION_SECONDS)};
}
export function sessionCookie(req:Request,token:string,maxAge:number){
  const secure=new URL(req.url).protocol==='https:'||(process.env.NODE_ENV==='production'&&process.env.APP_URL?.startsWith('https://'));
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure?'; Secure':''}`;
}
function cookieToken(req:Request){const value=(req.headers.get('cookie')||'').split(';').find(part=>part.trim().startsWith(COOKIE+'='));return value?value.trim().slice(COOKIE.length+1):'';}
export async function getCurrentUser(req:Request):Promise<WBUser|null>{
  await ensureWorkbenchSchema();const token=cookieToken(req);if(!token||token.length>256)return null;
  const result=await query<WBUser>("SELECT u.id,u.email,u.name FROM wb_sessions s JOIN wb_users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>NOW() AND u.password_hash NOT LIKE 'reader-owner-claim-v1:%'",[hash(token)]);return result.rows[0]||null;
}
export async function requireActor(req:Request):Promise<Actor>{
  await ensureWorkbenchSchema();const authorization=req.headers.get('authorization')||'';
  if(authorization.startsWith('Bearer ')){
    const token=authorization.slice(7).trim();if(!token||token.length>300)throw new WorkbenchError(401,'客户端凭据无效。','unauthorized');
    const result=await query<{id:string;name:string;scopes:string[]}>('UPDATE wb_agents SET last_used_at=NOW() WHERE token_hash=$1 AND revoked_at IS NULL RETURNING id,name,scopes',[hash(token)]);
    const row=result.rows[0];if(!row)throw new WorkbenchError(401,'客户端凭据无效或已撤销。','unauthorized');
    return {id:row.id,name:row.name,type:'agent',scopes:row.scopes};
  }
  const user=await getCurrentUser(req);if(!user)throw new WorkbenchError(401,'请先登录。','unauthorized');
  if(!['GET','HEAD','OPTIONS'].includes(req.method))assertWriteOrigin(req);
  return actorFor(user);
}
export async function logoutOwner(req:Request){assertWriteOrigin(req);await ensureWorkbenchSchema();const token=cookieToken(req);if(token)await query('DELETE FROM wb_sessions WHERE token_hash=$1',[hash(token)]);return sessionCookie(req,'',0);}
export async function createAgent(actor:Actor,data:Record<string,unknown>){
  requireOwner(actor);const name=typeof data.name==='string'?data.name.trim():'';
  const scopes=Array.isArray(data.scopes)?[...new Set(data.scopes)]:[];
  const allowed=new Set([...recordKinds.filter(kind=>kind!=='publicationBatches').flatMap(kind=>[`${kind}:read`,`${kind}:write`]),'tasks:report','mcp:use','publish:read','publish:draft','publish:execute']);
  if(!name||name.length>100||!scopes.length||scopes.some(scope=>typeof scope!=='string'||!allowed.has(scope)))throw new WorkbenchError(400,'请填写客户端名称并选择有效权限。','invalid_agent');
  const id=randomUUID(),token='rwb_'+randomBytes(32).toString('base64url');
  await ensureWorkbenchSchema();await query('INSERT INTO wb_agents(id,name,token_hash,scopes) VALUES($1,$2,$3,$4::jsonb)',[id,name,hash(token),JSON.stringify(scopes)]);
  await audit(actor,'agent.created','agents',id,{scopes});return {id,name,scopes,token};
}
export async function listAgents(actor:Actor){requireOwner(actor);await ensureWorkbenchSchema();return (await query('SELECT id,name,scopes,revoked_at AS "revokedAt",last_used_at AS "lastUsedAt",created_at AS "createdAt" FROM wb_agents ORDER BY created_at DESC')).rows;}
export async function revokeAgent(actor:Actor,id:string){requireOwner(actor);await ensureWorkbenchSchema();const result=await query('UPDATE wb_agents SET revoked_at=NOW() WHERE id=$1 AND revoked_at IS NULL RETURNING id',[id]);if(!result.rowCount)throw new WorkbenchError(404,'客户端不存在或已撤销。','not_found');await audit(actor,'agent.revoked','agents',id);}
export async function listAudit(actor:Actor,limit=100){requireOwner(actor);await ensureWorkbenchSchema();return (await query('SELECT id,actor_name AS "actorName",actor_type AS "actorType",action,resource_kind AS "resourceKind",resource_id AS "resourceId",details,created_at AS "createdAt" FROM wb_audit ORDER BY created_at DESC LIMIT $1',[Math.min(Math.max(limit,1),500)])).rows;}
