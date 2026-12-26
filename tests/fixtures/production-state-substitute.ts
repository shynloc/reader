/** TEST PROCESS ONLY. An in-memory compiled copy of the state module replaces
 * its frozen native I/O reference with a per-open fixture adapter. This preserves
 * journal fault coverage but does not exercise or prove a production fence. */
import Module, {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {dirname} from 'node:path';
import ts from 'typescript';
import type {ProductionStateIO} from '../../src/lib/workbench/private-release-production-state-native';

const req=createRequire(__filename),nativePath=req.resolve('../../src/lib/workbench/private-release-production-state-native.ts'),statePath=req.resolve('../../src/lib/workbench/private-release-production-state.ts');
const native=req(nativePath) as typeof import('../../src/lib/workbench/private-release-production-state-native');
let next:ProductionStateIO|undefined;
export const fixtureStateControl={set(value:ProductionStateIO){next=value;}};
const nativeSubstitute=new Module(nativePath);nativeSubstitute.filename=nativePath;nativeSubstitute.loaded=true;
nativeSubstitute.exports={...native,getNativeProductionStateIO(){if(!next)throw new Error('Synthetic state I/O not configured');const value=next;next=undefined;return value;}};
req.cache[nativePath]=nativeSubstitute;
const source=readFileSync(statePath,'utf8'),needle='stores.set(value,{profile,io:nativeStateIO})';
if(source.split(needle).length!==2)throw new Error('Synthetic state source changed');
const fixtureSource=source.replace('const nativeStateIO=getNativeProductionStateIO();','').replace(needle,'stores.set(value,{profile,io:getNativeProductionStateIO()})');
const compiled=ts.transpileModule(fixtureSource,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText;
const stateSubstitute=new Module(statePath);stateSubstitute.filename=statePath;stateSubstitute.paths=(Module as unknown as {_nodeModulePaths:(path:string)=>string[]})._nodeModulePaths(dirname(statePath));req.cache[statePath]=stateSubstitute;(stateSubstitute as Module & {_compile:(code:string,path:string)=>void})._compile(compiled,statePath);stateSubstitute.loaded=true;
