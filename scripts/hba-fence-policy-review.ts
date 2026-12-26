/**
 * Offline HBA policy text for human review and isolated tests only.
 * This file cannot authorize, install, reload, probe or release a fence. Caller
 * input is a candidate, not evidence of the runner or of an approved window.
 */
import {isIP} from 'node:net';
import {isProxy} from 'node:util/types';

export class HbaFenceUnconfiguredError extends Error {
  readonly code='hba_fence_unconfigured';
  constructor(){super('The native maintenance fence controller is not configured.');this.name='HbaFenceUnconfiguredError';}
}

/** No input, filesystem, clock, network or process state is read. */
export async function openNativeHbaFenceController():Promise<never>{throw new HbaFenceUnconfiguredError();}

type Candidate={readonly administratorRole:string;readonly runnerIPv4:string;readonly runnerIPv6:string|null};
const ROLE=/^[a-z_][a-z0-9_]{0,62}$/;
const RESERVED=new Set(['all','reader','replication','sameuser','samerole','samegroup']);
function acceptableIPv6(value:unknown):boolean{
  if(value===null)return true;
  if(typeof value!=='string'||isIP(value)!==6||value.includes('%'))return false;
  // URL canonicalization also exposes mapped IPv4 written as full hexadecimal.
  try{const canonical=new URL('http://['+value+']/').hostname.toLowerCase();return canonical!=='[::]'&&!canonical.startsWith('[::ffff:');}catch{return false;}
}

/** Return a candidate policy, not an authorization or proof of enforcement. */
export function compileHbaFencePolicyForReview(input:Candidate):string{
  if(!input||typeof input!=='object'||isProxy(input))throw new TypeError('Invalid HBA policy candidate');
  const prototype=Object.getPrototypeOf(input),descriptors=Object.getOwnPropertyDescriptors(input),names=['administratorRole','runnerIPv4','runnerIPv6'];
  if((prototype!==Object.prototype&&prototype!==null)||Reflect.ownKeys(descriptors).length!==names.length||!names.every(key=>Object.hasOwn(descriptors,key)&&descriptors[key].enumerable&&Object.hasOwn(descriptors[key],'value')))throw new TypeError('Invalid HBA policy candidate');
  const {administratorRole,runnerIPv4,runnerIPv6}=Object.fromEntries(names.map(key=>[key,descriptors[key].value])) as Candidate;
  if(typeof administratorRole!=='string'||!ROLE.test(administratorRole)||RESERVED.has(administratorRole)||typeof runnerIPv4!=='string'||isIP(runnerIPv4)!==4||runnerIPv4==='0.0.0.0'||!acceptableIPv6(runnerIPv6))throw new TypeError('Invalid HBA policy candidate');
  return [
    '# Candidate only. Verify administrator identity and source addresses independently.',
    'local replication all reject',
    `local all ${administratorRole} scram-sha-256`,
    'local all all reject',
    `host reader reader ${runnerIPv4}/32 scram-sha-256`,
    ...(runnerIPv6===null?[]:[`host reader reader ${runnerIPv6}/128 scram-sha-256`]),
    'host replication all 0.0.0.0/0 reject',
    'host replication all ::/0 reject',
    'host all all 0.0.0.0/0 reject',
    'host all all ::/0 reject',
    ''
  ].join('\n');
}
