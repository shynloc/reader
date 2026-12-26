/** Offline review values only. Does not read production state, a key, a file,
 * a network endpoint or authorize an operation. */
import {basename} from 'node:path';
import {productionPlanningInputSha256} from '../src/lib/workbench/private-migration-production-release';

export function productionPrepareReviewValues(args:readonly string[]){
 let expectedPreparedSchemaSha256:string,mode:'probe'|'prepare-plan';
 if(args.length===1&&args[0]==='--probe'){expectedPreparedSchemaSha256='0'.repeat(64);mode='probe';}
 else if(args.length===1&&/^--schema-sha256=[a-f0-9]{64}$/.test(args[0])&&!/^--schema-sha256=0{64}$/.test(args[0])){expectedPreparedSchemaSha256=args[0].slice('--schema-sha256='.length);mode='prepare-plan';}
 else throw new Error('prepare_review_input_invalid');
 return {format:'reader-production-prepare-review-values/1',mode,prepareExpectedSchemaSha256:expectedPreparedSchemaSha256,
  planningInputSha256:productionPlanningInputSha256({kind:'prepare',expectedPreparedSchemaSha256}),
  sourceObserved:false,targetObserved:false,signatureCreated:false,operationAuthorized:false};
}
if(process.argv[1]&&/^production-prepare-review\.(?:ts|js|cjs)$/.test(basename(process.argv[1]))){
 try{process.stdout.write(JSON.stringify(productionPrepareReviewValues(process.argv.slice(2)))+'\n');}
 catch{process.stderr.write('{"ok":false,"code":"prepare_review_input_invalid"}\n');process.exitCode=1;}
}
