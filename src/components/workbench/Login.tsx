'use client';
import {useRef,useState,type FormEvent,type ReactNode} from 'react';
import {ArrowRight,ArrowUpRight,Eye,EyeSlash} from '@phosphor-icons/react';
import {api,WorkbenchApiError} from './api';
import useButtonFeedback from './visuals/useButtonFeedback';
import './login.css';

export function Login({initialized,setupCodeRequired=false,reclaim=false,onSuccess,theme,onTheme,background}:{initialized:boolean;setupCodeRequired?:boolean;reclaim?:boolean;onSuccess:()=>Promise<void>;theme:string;onTheme:(theme:string)=>void;background?:ReactNode}){
 const [message,setMessage]=useState(''),[busy,setBusy]=useState(false),[showPassword,setShowPassword]=useState(false);
 const root=useRef<HTMLDivElement>(null);useButtonFeedback(root,theme==='holo');
 async function submit(event:FormEvent<HTMLFormElement>){
  event.preventDefault();if(busy)return;const values=new FormData(event.currentTarget),password=String(values.get('password')||'');
  if(!initialized&&password!==String(values.get('confirmPassword')||'')){setMessage('两次输入的密码不一致，请重新确认。');return;}
  setMessage('');setBusy(true);
  try{
   await api('auth/'+(initialized?'login':'setup'),{method:'POST',body:JSON.stringify({email:String(values.get('email')||''),password,...(!initialized?{name:String(values.get('name')||''),...(setupCodeRequired?{setupCode:String(values.get('setupCode')||'')}:{})}:{})})});
   await onSuccess();
  }catch(error){
   if(error instanceof WorkbenchApiError&&error.code==='already_initialized'){
    setMessage('管理员账户已创建，请使用已有账户登录。');
    try{await onSuccess();}catch{/* Retain the explanation and let the user retry. */}
   }else setMessage(error instanceof Error?error.message:'连接失败，请稍后重试。');
  }finally{setBusy(false);}
 }
 return <div ref={root} className={'app wb-login theme-'+theme}>
  {background}
  <header className="wb-login-top"><a href="/" className="wb-login-brand" aria-label="Reader 自媒体工作台">Reader<span>自媒体工作台</span></a><div className="wb-login-theme" aria-label="选择外观">{([['light','浅色'],['dark','深色'],['holo','炫技']] as const).map(([value,label])=><button key={value} type="button" aria-pressed={theme===value} onClick={()=>onTheme(value)}>{label}</button>)}</div></header>
  <div className="wb-login-layout">
   <section className="wb-login-intro" aria-label="工作台介绍"><p className="wb-login-kicker"><i/> READER WORKSPACE <span> / </span> 01</p><h1>从想法<br/><em>到作品。</em></h1><p className="wb-login-intro-copy">让阅读、选题、创作和发布，在一个空间自然流转。</p><div className="wb-login-index" aria-hidden="true"><span>READ</span><i/><span>CREATE</span><i/><span>PUBLISH</span></div></section>
   <main className="wb-login-main"><section className="wb-login-card" aria-labelledby="wb-login-title"><div className="wb-login-card-top"><span>YOUR WORKSPACE</span><span>{initialized?'WELCOME BACK':'GET STARTED'}</span></div><div className="wb-login-card-heading"><p className="wb-login-overline">{initialized?'欢迎回来':reclaim?'恢复工作台':'第一次使用'}</p><h2 id="wb-login-title">{initialized?'登录工作台':'创建管理员账户'}</h2><p>{initialized?'登录后继续你的工作。':reclaim?'设置新的管理员登录方式，已有内容和记录会保留。':'第一个注册的账户将成为管理员，完成后即可进入工作台。'}</p></div>
    <form className="wb-login-form" onSubmit={submit}>
     {!initialized&&<label><span>称呼</span><input name="name" autoComplete="name" placeholder="你希望如何被称呼" maxLength={100} required/></label>}
     <label><span>邮箱</span><input name="email" type="email" autoComplete="username" placeholder="name@example.com" maxLength={254} required/></label>
     <label><span>密码</span><div className="wb-login-password"><input name="password" type={showPassword?'text':'password'} autoComplete={initialized?'current-password':'new-password'} placeholder={initialized?'输入密码':'至少 12 位'} minLength={12} maxLength={256} required/><button type="button" aria-label={showPassword?'隐藏密码':'显示密码'} aria-pressed={showPassword} onClick={()=>setShowPassword(!showPassword)}>{showPassword?<EyeSlash size={20}/>:<Eye size={20}/>}</button></div></label>
     {!initialized&&<label><span>确认密码</span><input name="confirmPassword" type="password" autoComplete="new-password" placeholder="再次输入密码" minLength={12} maxLength={256} required/></label>}
     {!initialized&&setupCodeRequired&&<label><span>一次性注册授权码</span><input name="setupCode" type="password" autoComplete="off" placeholder="输入部署时提供的授权码" minLength={43} maxLength={43} required/></label>}
     {message&&<p className="wb-login-error" role="alert">{message}</p>}
     <button type="submit" className="wb-login-submit" disabled={busy}><span>{busy?'正在连接…':initialized?'进入工作台':'创建并进入'}</span><ArrowRight size={19}/></button>
    </form><div className="wb-login-footer"><span>你的内容，从这里开始。</span><a href="/daily">阅读公开日报 <ArrowUpRight size={16}/></a></div>
   </section></main>
  </div><div className="wb-login-baseline"><span>READER / 朝夕读报</span><span>一个属于你的创作空间</span></div>
 </div>;
}
