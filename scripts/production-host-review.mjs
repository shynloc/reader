/** Offline comparison only. It collects no facts and never grants a capability. */
import {isProxy} from 'node:util/types';
import {basename} from 'node:path';

const hex=/^[a-f0-9]{64}$/;
const image=/^sha256:[a-f0-9]{64}$/;
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const decimal=/^[1-9][0-9]{0,19}$/;
const device=/^(?:0|[1-9][0-9]{0,19})$/;
const name=/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const number=value=>Number.isSafeInteger(value)&&value>=0;
const stringPattern=pattern=>value=>typeof value==='string'&&pattern.test(value);

// Fixed, non-secret identity facts. Null means unknown; it never means success.
// This is a review projection, not the much larger signed v2 host profile.
const schema=Object.freeze({
  sourceId:stringPattern(hex),bootId:stringPattern(uuid),instanceId:stringPattern(uuid),jobId:stringPattern(uuid),receiptSha256:stringPattern(hex),artifactId:stringPattern(uuid),
  cipherSha256:stringPattern(hex),plaintextSha256:stringPattern(hex),databaseSha256:stringPattern(hex),schemaSha256:stringPattern(hex),
  imageId:stringPattern(image),bundleSha256:stringPattern(hex),daemonId:stringPattern(name),composeProject:stringPattern(name),
  pgContainerId:stringPattern(hex),pgImageId:stringPattern(image),pgDatabase:stringPattern(name),pgDatabaseOid:stringPattern(decimal),
  pgSystemIdentifier:stringPattern(decimal),pgServerVersion:stringPattern(/^16[0-9]{4}$/),pgRole:stringPattern(name),
  pgPostmasterStartEpochMicros:stringPattern(decimal),pgSchemaSha256:stringPattern(hex),pgDataSha256:stringPattern(hex),protectedPublicSha256:stringPattern(hex),
  pgVolumeName:stringPattern(name),pgVolumeIdentitySha256:stringPattern(hex),pgRunning:value=>typeof value==='boolean',
  networkId:stringPattern(hex),networkMembershipSha256:stringPattern(hex),
  webContainerId:stringPattern(hex),webImageId:stringPattern(image),rollbackImageId:stringPattern(image),webPort:number,
  mediaVolumeName:stringPattern(name),mediaVolumeIdentitySha256:stringPattern(hex),mediaDevice:stringPattern(device),mediaInode:stringPattern(decimal),mediaInventorySha256:stringPattern(hex),
  mediaUid:number,mediaGid:number,mediaMode:number,mediaFiles:number,mediaBytes:number,mediaReferences:number,mediaAssetRows:number,
  stateVolumeName:stringPattern(name),stateVolumeIdentitySha256:stringPattern(hex),stateStoreId:stringPattern(uuid),stateDevice:stringPattern(device),stateInode:stringPattern(decimal),stateMarkerSha256:stringPattern(hex),stableTargetFingerprint:stringPattern(hex),
  runnerContainerId:stringPattern(hex),runnerConfigSha256:stringPattern(hex),runnerUid:number,runnerGid:number,runnerRootReadOnly:value=>typeof value==='boolean',runnerDockerSocketMounted:value=>typeof value==='boolean',windowGeneration:stringPattern(uuid),
  webRunning:value=>typeof value==='boolean',webDrained:value=>typeof value==='boolean',
  analyticsDrained:value=>typeof value==='boolean',readerDrained:value=>typeof value==='boolean',
  cronPaused:value=>typeof value==='boolean',activeWebRequests:number,
  activeAnalyticsRequests:number,activeReaderTasks:number
});
export const productionHostReviewFields=Object.freeze(Object.keys(schema));
export const productionHostReviewPlan=Object.freeze({
  mode:'offline-plan',hostContacted:false,environmentRead:false,filesRead:false,
  signingKeyRead:false,signatureCreated:false,databaseContacted:false,resourcesStarted:false,
  productionCapabilityGranted:false,productionReleaseReady:false,
  usage:'Provide two complete flat projections as JSON on stdin with --compare-stdin; use null for unknown facts.',
  fields:productionHostReviewFields,
  limitations:Object.freeze([
    'Comparison does not establish who observed a fact, when it was observed, or whether either input is trustworthy.',
    'Matching projections cannot prove the source is sealed, writers drained, the database unchanged, or the host signature trusted.',
    'This projection omits required v2 fields and is not a valid v2 profile, signed proof, deployment approval, or launcher.'
  ])
});
class ReviewError extends Error{constructor(){super('Offline host review input refused.');this.code='review_input_invalid';}}
function check(value){if(!value)throw new ReviewError();}
function object(value,keys){
  check(value&&typeof value==='object'&&!Array.isArray(value)&&!isProxy(value)&&[Object.prototype,null].includes(Object.getPrototypeOf(value)));
  const d=Object.getOwnPropertyDescriptors(value),own=Reflect.ownKeys(d);
  check(own.length===keys.length&&own.every(key=>typeof key==='string'&&keys.includes(key)&&d[key].enumerable&&Object.hasOwn(d[key],'value')));
  return d;
}
function projection(value){
  const descriptors=object(value,productionHostReviewFields),out={};
  for(const key of productionHostReviewFields){
    const item=descriptors[key].value,validate=schema[key];
    check(item===null||((typeof item==='string'&&item.length<=128||typeof item==='number'||typeof item==='boolean')&&validate(item)));
    out[key]=item;
  }
  return out;
}
export function compareProductionHostReview(input){
  const d=object(input,['reviewed','observed']),reviewed=projection(d.reviewed.value),observed=projection(d.observed.value);
  const missing=[],different=[],matching=[];
  for(const key of productionHostReviewFields){
    if(reviewed[key]===null||observed[key]===null)missing.push(key);
    else if(reviewed[key]!==observed[key])different.push(key);
    else matching.push(key);
  }
  return {format:'reader-production-host-offline-review/1',mode:'offline-comparison',matching,different,missing,
    provenanceVerified:false,freshnessVerified:false,sourceSealed:false,writerQuiescenceVerified:false,
    hostSignatureVerified:false,productionCapabilityGranted:false,productionReleaseReady:false};
}
export function parseProductionHostReviewOptions(args){
  check(Array.isArray(args)&&(args.length===0||args.length===1&&['--plan','--compare-stdin'].includes(args[0])));
  return args[0]==='--compare-stdin'?'compare':'plan';
}
// JSON.parse accepts duplicate keys. Refuse them, including alternate escaped
// spellings, so a human reviewer and this tool cannot read different values.
function rejectDuplicateKeys(text){
  let index=0;
  const ws=()=>{while(/[\x20\t\r\n]/.test(text[index]||'\0'))index++;};
  const string=()=>{check(text[index]==='"');const start=index++;for(;;){check(index<text.length);const c=text[index++];if(c==='\\'){check(index<text.length);index++;}else if(c==='"')break;}return JSON.parse(text.slice(start,index));};
  const value=depth=>{check(depth<=2);ws();if(text[index]==='{'){
    index++;ws();const keys=new Set();if(text[index]==='}'){index++;return;}
    for(;;){ws();const key=string();check(!keys.has(key));keys.add(key);ws();check(text[index++]===':');value(depth+1);ws();const separator=text[index++];if(separator==='}')break;check(separator===',');}
  }else if(text[index]==='"')string();else{const token=/^(?:null|true|false|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(index));check(token);index+=token[0].length;}};
  value(0);ws();check(index===text.length);
}
async function readStdin(){
  const chunks=[];let size=0;
  for await(const chunk of process.stdin){const bytes=Buffer.from(chunk);size+=bytes.length;check(size<=65536);chunks.push(bytes);}
  check(size>0);const text=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks));
  try{const parsed=JSON.parse(text);rejectDuplicateKeys(text);return parsed;}catch{throw new ReviewError();}
}
if(process.argv[1]&&basename(process.argv[1])==='production-host-review.mjs'){
  (async()=>{const mode=parseProductionHostReviewOptions(process.argv.slice(2));const result=mode==='plan'?productionHostReviewPlan:compareProductionHostReview(await readStdin());process.stdout.write(JSON.stringify(result)+'\n');})().catch(()=>{process.stderr.write(JSON.stringify({ok:false,code:'review_input_invalid'})+'\n');process.exitCode=1;});
}
