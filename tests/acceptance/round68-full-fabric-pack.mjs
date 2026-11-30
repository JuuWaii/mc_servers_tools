// Explicit isolated test only. Real pack, exact candidate, closed egress.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sha256File } from './round30/fabric-harness.mjs';

assert.equal(process.argv.length,4);
assert.equal(process.argv[2],'--authorized-pack-test-eula');
const base=process.argv[3];
assert.equal(fs.realpathSync(base),base);
assert.match(path.basename(base),/^mc001-r68-fabric-[A-Za-z0-9]+$/);
assert.equal(fs.realpathSync(os.tmpdir()),path.join(base,'tmp'));
assert.equal(process.env.HOME,path.join(base,'home'));
assert.deepEqual(fs.readdirSync(base).sort(),['bin','home','profile.sb','tmp']);
const GAME=36943,API=36944;
const profile=`(version 1)\n(allow default)\n(deny file-write*)\n(allow file-write* (subpath "${base}") (literal "/dev/null"))\n(deny network*)\n${[GAME,API].flatMap(p=>[`(allow network-bind (local tcp "localhost:${p}"))`,`(allow network-inbound (local tcp "localhost:${p}"))`,`(allow network-outbound (remote tcp "localhost:${p}"))`]).join('\n')}\n`;
assert.equal(fs.readFileSync(path.join(base,'profile.sb'),'utf8'),profile);
const ownPs=path.join(base,'bin/ps');assert.equal(process.env.PATH.split(':')[0],path.dirname(ownPs));
const root=fileURLToPath(new URL('../../',import.meta.url));
const app=path.join(root,'.local/round67-release-worktree/desktop/shell/.build/MC-001.app');
const backend=path.join(app,'Contents/Resources/backend');
assert.equal(fs.realpathSync(process.execPath),path.join(app,'Contents/Resources/runtime/node'));
const release=JSON.parse(fs.readFileSync(`${app}.manifest.release.json`,'utf8'));
assert.equal(release.artifact.treeHash,'fbb24d0e28a72c0c8489d088b016b6701fc440d71c7ff6bb677519f9f39adea0');
assert.equal(release.sourceIdentity.commit,'ad207939d85a984c9221cc082b5a4ce7bd323665');
const jdk=path.join(root,'.local/managed-jdks/temurin-21/Contents/Home/bin/java');
assert.equal(sha256File(jdk).sha256,'0f642542ea1f0be6957557c0db96653ec128113bb5a4aaa7c2534d1d72ddb51f');
const layoutRoot=path.join(root,'.local/r68-fabric-0.16.10-acceptance');
const layoutPath=path.join(layoutRoot,'layout.json');
const layout=JSON.parse(fs.readFileSync(layoutPath,'utf8'));
const layoutFacts=JSON.parse(fs.readFileSync(path.join(root,'tests/sources/e2e/evidence/round68-folded-fabric-layout.json'),'utf8'));
assert.equal(layout.files.length,11);assert.deepEqual(layout.files,layoutFacts.files);
const artifact=layout.files.find(f=>f.path==='server/server.jar');
assert.deepEqual({size:artifact.size,sha256:artifact.sha256},{size:168438,sha256:'283d2675e78f9e5670330e2ed048331c533ee2d32f3746f9d56d527a74074e6c'});
const prior=JSON.parse(fs.readFileSync(path.join(root,'docs/evidence/reinstall/round67-packaged-stopped-modrinth-import.json'),'utf8'));
const expected=JSON.parse(fs.readFileSync(path.join(root,'docs/evidence/reinstall/round62-server-optimization-inspect.json'),'utf8'));
assert.equal(prior.appIdentity.treeHash,release.artifact.treeHash);
assert.equal(prior.downloaded.length,10);assert.equal(expected.dependencyFiles.length,10);
const digest=(b,kind)=>createHash(kind).update(b).digest('hex');
const topPath=path.join(layoutRoot,artifact.path);
const pinnedModFiles=new Map(expected.dependencyFiles.map(f=>[f.downloads[0],{...f,sha256:prior.downloaded.find(x=>x.path===f.path).sha256}]));
const load=rel=>import(pathToFileURL(path.join(backend,rel)));
const [{openDatabase},r,{EventBus},{createApp},{SessionStore},{InstanceService},{InstanceLocks},{CoreReceiptStore},{OperationService},{JavaService},{ProcessManager},{writeCoreArtifact},{armConsent,recordConsent},{loadConfig},{inspectMrpack},{commitImport}]=await Promise.all(['db/database.js','db/repositories.js','server/events.js','server/app.js','auth/sessions.js','runtime/instance-service.js','runtime/instance-locks.js','runtime/core-receipts.js','runtime/operations.js','runtime/java-service.js','runtime/process-manager.js','sources/core-write.mjs','runtime/eula-consent.js','core/config.js','imports/mrpack.mjs','imports/commit.mjs'].map(load));
const dataDir=path.join(base,'manager');fs.mkdirSync(dataDir,{mode:0o700});
const token=randomBytes(32).toString('hex'),config=loadConfig({MC001_DATA_DIR:dataDir,MC001_PORT:String(API),MC001_TOKEN:token});
const db=openDatabase(path.join(dataDir,'data/mc001.sqlite'),path.join(backend,'db/migrations'));
const bus=new EventBus({bufferSize:1200}),instances=new r.InstanceRepository(db),audit=new r.AuditRepository(db),runtimes=new r.RuntimeRepository(db),bindings=new r.JavaBindingRepository(db);
const instanceLocks=new InstanceLocks({db,ownerPid:process.pid,bootId:String(Date.now())}),coreReceipts=new CoreReceiptStore({db,locks:instanceLocks,installerVersion:'0.1.13/r68-isolated'});
const instanceService=new InstanceService({instances,audit,bus,dataDir,bindings}),operations=new OperationService({db,bus,audit});
const javaService=new JavaService({runtimes,bindings,instances,audit,bus,dataDir,javaRoots:[path.join(root,'.local/managed-jdks')]});
const processManager=new ProcessManager({db,instances,bindings,audit,bus,dataDir,allowHotBackups:false,locks:instanceLocks,coreReceipts});
const services={instances,audit,runtimes,bindings,instanceService,instanceLocks,coreReceipts,operations,javaService,processManager};
const api=createApp({config,bus,services,tokenStore:new SessionStore({db,staticToken:token}),logger:{error(){},log(){}}});
const req=async(p,method='GET',body,status=200)=>{const res=await fetch(`http://127.0.0.1:${API}${p}`,{method,headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(18000)});const x=await res.json();assert.equal(res.status,status,`${method} ${p}: ${JSON.stringify(x)}`);return x;};
const wait=async(ms,f)=>{const end=Date.now()+ms;while(Date.now()<end){const got=await f();if(got)return got;await sleep(200);}throw Error('bounded wait failed');};
const netProbe=(host,port)=>new Promise(resolve=>{const s=net.connect(port,host);s.once('connect',()=>{s.destroy();resolve('CONNECTED');});s.once('error',e=>resolve(e.code));s.setTimeout(1200,()=>{s.destroy();resolve('TIMEOUT');});});
const lsof=(pid,args)=>{const o=spawnSync('/usr/sbin/lsof',['-nP','-a','-p',String(pid),...args,'-Fn'],{encoding:'utf8',timeout:3000});assert.equal(o.error,undefined);assert.equal(o.stderr,'');assert.ok([0,1].includes(o.status));return o.stdout.trim();};
const listeners=pid=>lsof(pid,['-iTCP','-sTCP:LISTEN']);
const lsTime=pid=>execFileSync(ownPs,['-p',String(pid),'-o','lstart='],{encoding:'utf8'}).trim();
const row=id=>db.prepare('SELECT pid,proc_start_text,start_token,bound_java_path,bound_version FROM instance_process WHERE instance_id=?').get(id);
let id,owned,uri;
const identity=()=>{assert.deepEqual(row(id),owned);assert.equal(lsTime(owned.pid),owned.proc_start_text);};
const report={schema:'mc001.r68-full-fabric-pack-live/1',appTree:release.artifact.treeHash,source:release.sourceIdentity.commit,packSha256:prior.packSha256,mainDaemon:false,wildcardGuarantee:false};
try{
  report.egressProbe=await netProbe('192.0.2.1',443);assert.ok(['EPERM','EACCES'].includes(report.egressProbe));
  assert.equal(await netProbe('127.0.0.1',GAME),'ECONNREFUSED');
  await new Promise((resolve,reject)=>{api.server.once('error',reject);api.server.listen(API,'127.0.0.1',resolve);});
  const sourcePack=path.join(root,'.local/r62-server-optimization/server-optimization.mrpack');
  assert.deepEqual(sha256File(sourcePack),{size:161112,sha256:prior.packSha256});
  const input=path.join(dataDir,'imports/official.mrpack');fs.mkdirSync(path.dirname(input),{mode:0o700});fs.copyFileSync(sourcePack,input,fs.constants.COPYFILE_EXCL);
  const plan=await inspectMrpack(input);assert.deepEqual(plan.blockers,[]);assert.deepEqual(plan.files,expected.dependencyFiles);
  plan.planId='r68-private-offline-test';
  const cache=path.join(root,'.local/r68-server-optimization-deps/cache');
  const copiedMods=[];
  const imported=await commitImport({plan,services,confirmed:true,name:'r68-official-fabric',port:GAME,downloadImpl:async(url,{dest,hashes,size})=>{
    const mod=pinnedModFiles.get(url);assert.ok(mod);assert.equal(size,mod.size);assert.deepEqual(hashes,{sha1:mod.sha1,sha512:mod.sha512});
    const blob=path.join(cache,mod.sha256,'blob');assert.equal(fs.realpathSync(blob),blob);assert.deepEqual(sha256File(blob),{size,sha256:mod.sha256});
    const b=fs.readFileSync(blob);assert.equal(digest(b,'sha1'),mod.sha1);assert.equal(digest(b,'sha512'),mod.sha512);
    fs.writeFileSync(dest,b,{flag:'wx',mode:0o600});copiedMods.push(mod.path);
  }});
  assert.equal(copiedMods.length,10);id=imported.instanceId;uri=`/api/v1/instances/${id}`;
  assert.equal(instances.get(id).state,'stopped');assert.equal(instances.get(id).loaderVersion,'0.16.10');
  assert.deepEqual(imported.eula,{found:true,value:'true',adopted:false,action:'not-copied'});
  const gameRoot=path.join(dataDir,'instances',id);assert.equal(fs.realpathSync(gameRoot),gameRoot);
  assert.equal(fs.existsSync(path.join(gameRoot,'eula.txt')),false);
  const wrapper=path.join(gameRoot,prior.wrapper.path);assert.deepEqual(sha256File(wrapper),{size:artifact.size,sha256:artifact.sha256});
  assert.equal(fs.existsSync(path.join(gameRoot,'server/server.jar')),false);
  // Remove the pack-supplied executable from this fresh root. Independently pinned official-endpoint bytes provide the selected core.
  const quarantined=path.join(base,'imported-wrapper.not-for-execution');assert.equal(fs.realpathSync(wrapper),wrapper);assert.ok(!fs.existsSync(quarantined));fs.renameSync(wrapper,quarantined);
  const props=`server-ip=127.0.0.1\nserver-port=${GAME}\nonline-mode=false\nenable-rcon=false\nenable-query=false\nwhite-list=true\nenforce-whitelist=true\nview-distance=3\nsimulation-distance=3\n`;
  fs.writeFileSync(path.join(gameRoot,'server.properties'),props,{mode:0o600});
  for(const f of layout.files.filter(f=>f.path!==artifact.path)){
    assert.ok(f.path.startsWith('.fabric/server/')&&!f.path.split('/').includes('..'));
    const src=path.join(layoutRoot,f.path),dst=path.join(gameRoot,f.path);assert.equal(fs.realpathSync(src),src);
    assert.deepEqual(sha256File(src),{size:f.size,sha256:f.sha256});fs.mkdirSync(path.dirname(dst),{recursive:true,mode:0o700});assert.equal(fs.realpathSync(path.dirname(dst)),path.dirname(dst));fs.copyFileSync(src,dst,fs.constants.COPYFILE_EXCL);assert.deepEqual(sha256File(dst),{size:f.size,sha256:f.sha256});
  }
  const {runtime:j}=await req('/api/v1/runtimes/import','POST',{absPath:jdk,consentToProbeJava:true},201);assert.equal(j.major,21);
  await req(`${uri}/java-binding`,'PUT',{runtimeId:j.id,confirm:true});
  const copy=path.join(base,'top.jar');assert.deepEqual(sha256File(topPath),{size:artifact.size,sha256:artifact.sha256});fs.copyFileSync(topPath,copy,fs.constants.COPYFILE_EXCL);
  const official='https://meta.fabricmc.net/v2/versions/loader/1.21.4/0.16.10/1.0.1/server/jar';
  const op=operations.create({kind:'core.install',instanceId:id});
  operations.start(op,ctx=>writeCoreArtifact({instanceId:id,root:gameRoot,services,source:'fabric',resolved:{gameVersion:'1.21.4',loader:{kind:'fabric-loader',version:'0.16.10'},javaMajor:21,capabilities:{}},artifact:{fileName:'server.jar',hashes:{},license:'Apache-2.0'},downloaded:{cachePath:copy,finalUrl:official,sha256:artifact.sha256,size:artifact.size},operationId:op.id,signal:ctx.signal,beginCommit:ctx.beginCommit,commitWarning:ctx.commitWarning}));
  await op.done;assert.equal(op.state,'succeeded',JSON.stringify(op.error));
  const receipt=coreReceipts.getActive(id);assert.equal(receipt.artifactSha256,artifact.sha256);assert.equal(receipt.artifactSourceUrl,official);
  assert.equal((await req(`${uri}/startup-eligibility`)).eligibility,'blocked');
  const eula=path.join(gameRoot,'eula.txt');fs.writeFileSync(eula,'# Authorized fresh isolated acceptance only\neula=true\n',{flag:'wx',mode:0o600});
  const consent=armConsent(db,id);recordConsent(db,id,{nonce:consent.nonce,confirmation:consent.phrase,eulaPath:eula,by:'authorized-isolated-r68-test'});
  assert.equal((await req(`${uri}/startup-eligibility`)).eligibility,'ready');
  Object.assign(report,{id,javaVersion:j.version,modCount:copiedMods.length,modImport:'internal importer with pinned offline bytes; prior same-package HTTP download separate',receipt:{id:receipt.id,artifactSha256:receipt.artifactSha256,artifactSourceUrl:receipt.artifactSourceUrl},upstreamPublishedLauncherHash:false,importedWrapperExecuted:false,coreOperationId:op.id,copyLayout:layout.files.length-1});
  const started=await req(`${uri}/actions`,'POST',{action:'start',trustJar:true,coreReceiptId:receipt.id});owned=row(id);assert.equal(owned.pid,started.result.pid);assert.equal(owned.bound_java_path,jdk);identity();
  assert.ok(lsof(owned.pid,['-d','cwd']).split('\n').includes(`n${gameRoot}`));
  const lines=()=>fs.existsSync(path.join(gameRoot,'logs/latest.log'))?fs.readFileSync(path.join(gameRoot,'logs/latest.log'),'utf8').split('\n'):[];
  const ready=await wait(85000,()=>{
    identity();const names=listeners(owned.pid).split('\n').filter(f=>f.startsWith('n'));if(names.length)assert.deepEqual(names,[`n127.0.0.1:${GAME}`]);
    const log=lines(),done=log.find(l=>/Done \([^)]+\)! For help/.test(l)),loader=log.find(l=>l.includes('Loading Minecraft 1.21.4 with Fabric Loader 0.16.10'));
    return done&&loader&&names.length?{done,loader,names,pid:owned.pid,lithium:log.find(l=>l.includes('Loaded configuration file for Lithium')),loaded:log.filter(l=>/\b(fabric-api|ferritecore|modernfix|vmp|chunky|alternate-current|servercore|spark|c2me|lithium)\b/i.test(l)).slice(0,55)}:null;
  });
  assert.ok(ready.lithium);assert.equal(await netProbe('127.0.0.1',GAME),'CONNECTED');report.ready=ready;
  await req(`${uri}/actions`,'POST',{action:'stop',graceful:true,timeoutMs:15000});
  assert.equal(instances.get(id).state,'stopped');
}catch(e){report.error=String(e.stack??e).replaceAll(base,'<owned-temp>');if(uri){try{const {items}=await req(`${uri}/logs?cursor=0`);report.logTail=items.slice(-55).map(x=>x.line);}catch{}}process.exitCode=1;}
finally{
  try{
    if(id&&processManager.status(id).running){if(!owned)owned=row(id);identity();await processManager.stop(id,{graceful:true,timeoutMs:15000});}
    if(id)assert.equal(row(id),undefined);
    if(owned){assert.equal(listeners(owned.pid),'');assert.equal(spawnSync(ownPs,['-p',String(owned.pid),'-o','lstart=']).status,1);}
    assert.equal(await netProbe('127.0.0.1',GAME),'ECONNREFUSED');
    for(const table of ['instance_operation_lock','instance_lock'])assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n,0);
    report.cleanupConfirmed=true;
  }catch(e){report.cleanupError=String(e.stack??e).replaceAll(base,'<owned-temp>');process.exitCode=1;}
  fs.writeFileSync(path.join(base,'report.json'),JSON.stringify(report,null,2)+'\n',{flag:'wx',mode:0o600});
  if(api.server.listening)await new Promise(resolve=>api.server.close(resolve));db.close();
  console.log(JSON.stringify({ok:Boolean(report.ready&&!report.error&&report.cleanupConfirmed),report:path.join(base,'report.json')}));
}
