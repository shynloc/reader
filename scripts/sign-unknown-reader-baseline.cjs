/** Offline Owner signer for an explicitly unknown Reader baseline. Key: FD 3. */
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const fail=()=>{throw Error('unknown_baseline_signing_refused')};
try{
 if(process.argv.length!==3)fail();const root=path.resolve(process.argv[2]);let input='';
 process.stdin.setEncoding('utf8');process.stdin.on('data',x=>{input+=x;if(Buffer.byteLength(input)>4*1024*1024)process.exit(1)});
 process.stdin.on('end',()=>{let secret;try{
  const req=JSON.parse(input);if(!req||Object.keys(req).sort().join(',')!=='expectedOwnerSha256,manifestSha256,review'||!/^[a-f0-9]{64}$/.test(req.expectedOwnerSha256)||!/^[a-f0-9]{64}$/.test(req.manifestSha256))fail();
  const manifestBytes=fs.readFileSync(path.join(root,'manifest.json'));if(crypto.createHash('sha256').update(manifestBytes).digest('hex')!==req.manifestSha256)fail();
  const manifest=JSON.parse(manifestBytes),rel='src/lib/workbench/production-reader-baseline.js',entry=manifest.outputs?.filter(x=>x.path===rel);
  if(manifest.format!=='reader-private-release-bundle/1'||!Array.isArray(manifest.outputs)||manifest.outputs.length<1||manifest.outputs.length>256)fail();
  const seen=new Set();for(const item of manifest.outputs){if(!item||Object.keys(item).sort().join(',')!=='path,sha256'||typeof item.path!=='string'||!/^((scripts|src)\/[A-Za-z0-9_./-]+\.js|package\.json)$/.test(item.path)||item.path.split('/').includes('..')||seen.has(item.path)||!/^[a-f0-9]{64}$/.test(item.sha256))fail();seen.add(item.path);const member=path.join(root,...item.path.split('/'));if(fs.lstatSync(member).isSymbolicLink()||!fs.statSync(member).isFile()||crypto.createHash('sha256').update(fs.readFileSync(member)).digest('hex')!==item.sha256)fail();}
  const file=path.join(root,...rel.split('/'));if(!Array.isArray(entry)||entry.length!==1||fs.lstatSync(file).isSymbolicLink()||crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')!==entry[0].sha256)fail();
  const chunks=[];let size=0;for(;;){const buf=Buffer.alloc(1024),n=fs.readSync(3,buf,0,buf.length,null);if(!n){buf.fill(0);break}size+=n;if(size>8192){buf.fill(0);fail()}chunks.push(buf.subarray(0,n))}secret=Buffer.concat(chunks);for(const chunk of chunks)chunk.fill(0);
  const key=crypto.createPrivateKey({key:secret,format:'der',type:'pkcs8'});if(key.asymmetricKeyType!=='ed25519'||crypto.createHash('sha256').update(crypto.createPublicKey(key).export({format:'der',type:'spki'})).digest('hex')!==req.expectedOwnerSha256)fail();
  const result=require(file).signOwnerUnknownReaderBaseline(req.review,key);process.stdout.write(JSON.stringify(result)+'\n');
 }catch{process.stderr.write('{"ok":false,"code":"unknown_baseline_signing_refused"}\n');process.exitCode=1}finally{secret?.fill(0)}});
}catch{process.stderr.write('{"ok":false,"code":"unknown_baseline_signing_refused"}\n');process.exitCode=1}
