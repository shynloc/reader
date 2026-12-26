import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {resolve} from 'node:path';

test('Windows claim code file is private and broad ACLs are rejected',{skip:process.platform!=='win32'},()=>{
 const script=resolve('scripts/owner-claim-code.ps1');
 const invoke=(...args:string[])=>spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-File',script,...args],{encoding:'utf8',windowsHide:true,timeout:20000});
 const created=invoke('-Action','create');assert.equal(created.status,0);const path=created.stdout.trim();
 assert.match(path,/owner-claim-[0-9a-f]{32}\\code$/i);assert.equal(invoke('-Action','verify','-TargetPath',path).status,0);
 try{
   execFileSync('icacls.exe',[path,'/grant','*S-1-1-0:R'],{windowsHide:true,stdio:'ignore'});
   assert.notEqual(invoke('-Action','verify','-TargetPath',path).status,0);
 }finally{
   execFileSync('icacls.exe',[path,'/remove:g','*S-1-1-0'],{windowsHide:true,stdio:'ignore'});
   assert.equal(invoke('-Action','verify','-TargetPath',path).status,0);
 }
});
