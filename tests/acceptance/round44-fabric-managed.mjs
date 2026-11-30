// Explicit isolated test only. Imports a checked local mrpack, then installs
// canonical Fabric endpoint bytes with an honest production receipt (not an
// offline HTTP /core API). Uses actual packaged createApp/ProcessManager.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inspectPinsAndPlan, CANDIDATE_DIR, CANDIDATE_MANIFEST, PLAN_V6, TOP_LAUNCHER, sha256File } from './round30/fabric-harness.mjs';

const controlMode=process.argv.length===6&&process.argv[5]==='--observe-live-control';
const zipMode=process.argv.length===6&&process.argv[5]==='--verify-round59-zip';
const modMode=zipMode||(process.argv.length===6&&process.argv[5]==='--verify-lithium');
assert.ok(process.argv.length===5||controlMode||modMode);
assert.equal(process.argv[2],'--authorized-managed-fabric-test-eula');
const [base,sb]=process.argv.slice(3,5);
assert.equal(fs.realpathSync(base),base);assert.equal(fs.realpathSync(os.tmpdir()),path.join(base,'tmp'));
assert.match(path.basename(base),/^mc001-r44-fabric-[A-Za-z0-9]+$/);
assert.deepEqual(fs.readdirSync(base).sort(),['bin','home','profile.sb','tmp']);
assert.equal(sb,path.join(base,'profile.sb'));
assert.equal(process.env.HOME,path.join(base,'home'));
const GAME=36543, API=36544;
const expectedProfile=`(version 1)\n(allow default)\n(deny file-write*)\n(allow file-write* (subpath "${base}") (literal "/dev/null"))\n(deny network*)\n${[GAME,API].flatMap(port=>[`(allow network-bind (local tcp "localhost:${port}"))`,`(allow network-inbound (local tcp "localhost:${port}"))`,`(allow network-outbound (remote tcp "localhost:${port}"))`]).join('\n')}\n`;
assert.equal(fs.readFileSync(sb,'utf8'),expectedProfile);
const ownPs=path.join(base,'bin/ps');assert.equal(process.env.PATH.split(':')[0],path.dirname(ownPs));
assert.ok(execFileSync(ownPs,['-p',String(process.pid),'-o','lstart='],{encoding:'utf8'}).trim());
const root=fileURLToPath(new URL('../../',import.meta.url));
const app=path.join(root,zipMode?'.local/round59-release-worktree/desktop/shell/.build/MC-001.app':modMode?'.local/round50-release-worktree/desktop/shell/.build/MC-001.app':'.local/round40-release-worktree/desktop/shell/.build/MC-001.app');
const backend=path.join(app,'Contents/Resources/backend');
assert.equal(fs.realpathSync(process.execPath),path.join(app,'Contents/Resources/runtime/node'));
const release=JSON.parse(fs.readFileSync(`${app}.manifest.release.json`,'utf8'));
assert.equal(release.artifact.treeHash,zipMode?'46337fdeecc71b577ee0ed12838391594156f9b4f30ab45b835c6905b5b6ccb3':modMode?'c551b60b145e3ebfe1010067fc2e1efdcc7d0c25cf8b15a22d0ad1f8db3dd326':'6aa7aa69a4d27aea2d16e45b00f7daebf0e1be306915d1ff345e32ffd6072813');
const jdk=path.join(root,'.local/managed-jdks/temurin-21/Contents/Home/bin/java');
const top='a2b9c645ade32bfc4ddd0281c3427a76e9b68e55000a5e1d2d77c76db39eb4a5';
for(const [file,pin] of [[jdk,'0f642542ea1f0be6957557c0db96653ec128113bb5a4aaa7c2534d1d72ddb51f'],[TOP_LAUNCHER,top],[CANDIDATE_MANIFEST,'43c3d4ae535dee64dc3c5a84b3ac03354231480258e2ca2f4ad3fe533b00363a'],[PLAN_V6,'943f4acc882b11071ae8bd4e96ab04c3610f3fd267b04ea8c100b96c7e308b50']]){
  assert.equal(fs.realpathSync(file),file);assert.equal(sha256File(file).sha256,pin);
}
const proof=inspectPinsAndPlan();assert.equal(proof.topLauncher.size,181840);
const load=rel=>import(pathToFileURL(path.join(backend,rel)));
const [{openDatabase},r,{EventBus},{createApp},{SessionStore},{InstanceService},{InstanceLocks},{CoreReceiptStore},{OperationService},{JavaService},{ProcessManager},{writeCoreArtifact},{armConsent,recordConsent},{loadConfig},{ConfigService}]=await Promise.all(['db/database.js','db/repositories.js','server/events.js','server/app.js','auth/sessions.js','runtime/instance-service.js','runtime/instance-locks.js','runtime/core-receipts.js','runtime/operations.js','runtime/java-service.js','runtime/process-manager.js','sources/core-write.mjs','runtime/eula-consent.js','core/config.js','runtime/config-service.js'].map(load));
const dataDir=path.join(base,'manager');fs.mkdirSync(dataDir,{mode:0o700});
const token=randomBytes(32).toString('hex');const config=loadConfig({MC001_DATA_DIR:dataDir,MC001_PORT:String(API),MC001_TOKEN:token});
const db=openDatabase(path.join(dataDir,'data/mc001.sqlite'),path.join(backend,'db/migrations'));
const bus=new EventBus({bufferSize:300}),instances=new r.InstanceRepository(db),audit=new r.AuditRepository(db),runtimes=new r.RuntimeRepository(db),bindings=new r.JavaBindingRepository(db);
const instanceLocks=new InstanceLocks({db,ownerPid:process.pid,bootId:String(Date.now())}),coreReceipts=new CoreReceiptStore({db,locks:instanceLocks,installerVersion:'0.1.13/r44-isolated'});
const instanceService=new InstanceService({instances,audit,bus,dataDir,bindings}),operations=new OperationService({db,bus,audit});
const javaService=new JavaService({runtimes,bindings,instances,audit,bus,dataDir,javaRoots:[path.join(root,'.local/managed-jdks')]});
const processManager=new ProcessManager({db,instances,bindings,audit,bus,dataDir,allowHotBackups:false,locks:instanceLocks,coreReceipts});
const configService = new ConfigService({ instances, audit, bus, locks:instanceLocks });
const services={instances,audit,runtimes,bindings,instanceService,instanceLocks,coreReceipts,operations,javaService,processManager,configService};
const api=createApp({config,bus,services,tokenStore:new SessionStore({db,staticToken:token}),logger:{error(){},log(){}}});
const req=async (p,{method='GET',body,status=200}={})=>{const res=await fetch(`http://127.0.0.1:${API}${p}`,{method,headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(12000)});const x=await res.json();assert.equal(res.status,status,`${method} ${p}: ${JSON.stringify(x)}`);return x;};
const wait=async (ms,f)=>{const end=Date.now()+ms;while(Date.now()<end){const got=await f();if(got)return got;await sleep(150);}throw Error('bounded wait failed');};
const netProbe=(host,port)=>new Promise(resolve=>{const s=net.connect(port,host);s.once('connect',()=>{s.destroy();resolve('CONNECTED');});s.once('error',e=>resolve(e.code));s.setTimeout(1200,()=>{s.destroy();resolve('TIMEOUT');});});
const watch=pid=>{const a=spawnSync('/usr/sbin/lsof',['-nP','-a','-p',String(pid),'-iTCP','-sTCP:LISTEN','-Fn'],{encoding:'utf8',timeout:2500});assert.equal(a.error,undefined);assert.equal(a.stderr,'');assert.ok([0,1].includes(a.status));return a.stdout.trim();};
const row=id=>db.prepare('SELECT pid,proc_start_text,start_token,bound_java_path,bound_version FROM instance_process WHERE instance_id=?').get(id);
let id,owned,gameRoot;
const report={phase:'authorized isolated packaged Fabric test',appTree:release.artifact.treeHash,managerRun:true,mainDaemon:false,upstreamPublishedLauncherHash:false,wildcardGuarantee:false};
const lsTime=pid=>execFileSync(ownPs,['-p',String(pid),'-o','lstart='],{encoding:'utf8'}).trim();
const identity=()=>{assert.deepEqual(row(id),owned);assert.equal(lsTime(owned.pid),owned.proc_start_text);};
try {
  report.egressProbe=await netProbe('192.0.2.1',443);assert.ok(['EPERM','EACCES'].includes(report.egressProbe));
  assert.equal(await netProbe('127.0.0.1',GAME),'ECONNREFUSED');
  await new Promise((resolve,reject)=>{api.server.once('error',reject);api.server.listen(API,'127.0.0.1',resolve);});
  const input=path.join(dataDir,'imports',zipMode?'local-minimal.zip':'local-minimal.mrpack');fs.mkdirSync(path.dirname(input),{mode:0o700,recursive:true});
  const pack=path.join(root,'tests/sources/fixtures',zipMode?'fabric-minimal-server-r58.zip':'local-minimal-fabric.mrpack');
  if(zipMode){report.zip=sha256File(pack);assert.deepEqual(report.zip,{size:1255,sha256:'66d0e5752178a55220a7d6211292064e2251123c96148b2208ea6a1b6e9b2f2c'});}
  else {report.mrpackSha256=sha256File(pack).sha256;assert.equal(report.mrpackSha256,'824ed5c6664db9cf334a1fc970abefda20d223aadf2fdabd5fe820244409f58a');}
  fs.copyFileSync(pack,input,fs.constants.COPYFILE_EXCL);
  const inspected=await req('/api/v1/imports/inspect',{method:'POST',body:{path:input}});assert.deepEqual(inspected.plan.blockers,[]);
  const {operation:imp}=await req('/api/v1/imports',{method:'POST',status:202,body:{planId:inspected.planId,confirm:true,name:'r44-fabric',core:'fabric',mcVersion:'1.21.4',port:GAME}});
  await wait(15000,async()=>{const {operation:o}=await req(`/api/v1/operations/${imp.id}`);assert.ok(!['failed','cancelled'].includes(o.state),JSON.stringify(o));return o.state==='succeeded';});
  const entry=(await req('/api/v1/instances')).items.find(i=>i.name==='r44-fabric');assert.equal(entry.port,GAME);
  id=entry.id;gameRoot=path.join(dataDir,'instances',id);assert.equal(fs.realpathSync(gameRoot),gameRoot);
  assert.equal(fs.existsSync(path.join(gameRoot,'eula.txt')),false);
  if(zipMode){
    const manifest=JSON.parse(fs.readFileSync(path.join(gameRoot,'.mc-import.json'),'utf8'));
    assert.equal(manifest.schemaVersion,2);
    assert.match(fs.readFileSync(path.join(gameRoot,'server.properties'),'utf8'),/^server-ip=127\.0\.0\.1$/m);
    assert.equal(fs.existsSync(path.join(gameRoot,'server/server.jar')),false);
    report.zipRoute={instanceStateBeforeInstall:entry.state,eulaImported:false,jarImported:false};
  }
  const uri=`/api/v1/instances/${id}`;
  const props=`server-ip=127.0.0.1\nserver-port=${GAME}\nonline-mode=false\nenable-rcon=false\nenable-query=false\nwhite-list=true\nenforce-whitelist=true\nview-distance=3\nsimulation-distance=3\n`;
  fs.writeFileSync(path.join(gameRoot,'server.properties'),props,{mode:0o600});
  for(const f of proof.manifest.files){const src=path.join(CANDIDATE_DIR,f.path),dst=path.join(gameRoot,f.path);assert.equal(fs.realpathSync(src),src);assert.ok(dst.startsWith(gameRoot+path.sep));fs.mkdirSync(path.dirname(dst),{mode:0o700,recursive:true});assert.equal(fs.realpathSync(path.dirname(dst)),path.dirname(dst));fs.copyFileSync(src,dst,fs.constants.COPYFILE_EXCL);assert.deepEqual(sha256File(dst),{sha256:f.sha256,size:f.size});}
  const {runtime:j}=await req('/api/v1/runtimes/import',{method:'POST',status:201,body:{absPath:jdk,consentToProbeJava:true}});assert.equal(j.major,21);
  await req(`${uri}/java-binding`,{method:'PUT',body:{runtimeId:j.id,confirm:true}});
  const copy=path.join(base,'top.jar');fs.copyFileSync(TOP_LAUNCHER,copy,fs.constants.COPYFILE_EXCL);assert.equal(sha256File(copy).sha256,top);
  const official='https://meta.fabricmc.net/v2/versions/loader/1.21.4/0.20.1/1.1.2/server/jar';
  const op=operations.create({kind:'core.install',instanceId:id});
  operations.start(op,ctx=>writeCoreArtifact({instanceId:id,root:gameRoot,services,source:'fabric',resolved:{gameVersion:'1.21.4',loader:{id:'fabric',version:'0.20.1'},javaMajor:21,capabilities:{}},artifact:{fileName:'server.jar',hashes:{sha256:top},license:null},downloaded:{cachePath:copy,finalUrl:official,sha256:top,size:181840},operationId:op.id,signal:ctx.signal,beginCommit:ctx.beginCommit,commitWarning:ctx.commitWarning}));
  await op.done;assert.equal(op.state,'succeeded',JSON.stringify(op.error));
  const receipt=coreReceipts.getActive(id);assert.equal(receipt.artifactSha256,top);assert.equal(receipt.artifactSourceUrl,official);assert.equal(receipt.provider,'fabric');
  if(modMode){
    const name='lithium-fabric-0.15.3+mc1.21.4.jar';
    const expected={size:797555,sha256:'153891e8d6988fedffa5098851a725a137c3e5ca04a89a8df409feb313623eb4'};
    const jar=path.join(root,'.local/r54-lithium',name);assert.equal(fs.realpathSync(jar),jar);assert.ok(fs.lstatSync(jar).isFile()&&fs.lstatSync(jar).nlink===1);
    assert.deepEqual(sha256File(jar),expected);
    const incoming=path.join(dataDir,'imports',name);fs.copyFileSync(jar,incoming,fs.constants.COPYFILE_EXCL);
    assert.deepEqual(sha256File(incoming),expected);
    const {operation}=await req(`${uri}/components`,{method:'POST',status:202,body:{source:'local',path:incoming,kind:'mod',trustConfirmed:true}});
    await wait(20000,async()=>{const {operation:status}=await req(`/api/v1/operations/${operation.id}`);assert.ok(!['failed','cancelled'].includes(status.state),JSON.stringify(status.error));return status.state==='succeeded';});
    const {components}=await req(`${uri}/components`);const found=components.find(c=>c.sha256===expected.sha256);
    assert.ok(found);assert.equal(found.kind,'mod');assert.equal(found.enabled,true);
    const installed=path.join(gameRoot,'mods',name);assert.equal(fs.realpathSync(installed),installed);assert.deepEqual(sha256File(installed),expected);
    report.mod={id:'lithium',version:'0.15.3',operationId:operation.id,componentId:found.id,exactFile:expected,upstreamVersion:'u8pHPXJl',installMethod:'HTTP local component install from previously SHA-verified official CDN bytes'};
  }
  assert.equal((await req(`${uri}/startup-eligibility`)).eligibility,'blocked');
  const eula=path.join(gameRoot,'eula.txt');fs.writeFileSync(eula,'# Explicit user authorization for fresh R44 isolated test only\neula=true\n',{flag:'wx',mode:0o600});
  const consent=armConsent(db,id);recordConsent(db,id,{nonce:consent.nonce,confirmation:consent.phrase,eulaPath:eula,by:'authorized-isolated-r44-test'});
  assert.equal((await req(`${uri}/startup-eligibility`)).eligibility,'ready');
  report.instanceId=id;report.importOperationId=imp.id;report.coreOperationId=op.id;report.receipt=receipt;report.javaVersion=j.version;
  const started=await req(`${uri}/actions`,{method:'POST',body:{action:'start',trustJar:true,coreReceiptId:receipt.id}});
  owned=row(id);assert.equal(owned.pid,started.result.pid);assert.equal(owned.bound_java_path,jdk);identity();
  const cwd=execFileSync('/usr/sbin/lsof',['-nP','-a','-p',String(owned.pid),'-d','cwd','-Fn'],{encoding:'utf8'});assert.ok(cwd.split('\n').includes(`n${gameRoot}`));
  const observed=await wait(60000,async()=>{identity();const fields=watch(owned.pid),names=fields.split('\n').filter(l=>l.startsWith('n'));if(names.length)assert.deepEqual(names,[`n127.0.0.1:${GAME}`]);const {items}=await req(`${uri}/logs?cursor=0`);const line=items.find(x=>/\[Server thread\/INFO\]: Done \([^)]+\)! For help, type "help"/.test(x.line));return line&&names.length?{fields,line:line.line,loader:items.find(e=>e.line.includes('Loading Minecraft 1.21.4 with Fabric Loader 0.20.1'))?.line}:null;});
  assert.ok(observed.loader);
  assert.equal(await netProbe('127.0.0.1',GAME),'CONNECTED');report.ready={...observed,pid:owned.pid,loopbackHandshake:true};
  if(modMode){
    const {items}=await req(`${uri}/logs?cursor=0`);
    const inventory=items.find(e=>/^\s*- lithium 0\.15\.3\+mc1\.21\.4\s*$/i.test(e.line));
    const applied=items.find(e=>/\[main\/INFO\]: Loaded configuration file for Lithium: \d+ options available, \d+ override\(s\) found\.$/.test(e.line));
    assert.ok(inventory&&applied,'Loader inventory alone does not prove the Lithium mixin plugin ran');
    report.mod.runtime={inventory:inventory.line,configOrMixin:applied.line,readySeq:items.find(e=>e.line===observed.line)?.seq};
  }
  if(controlMode){
    const {measureLiveControl}=await import('./round48-live-control.mjs');
    const request=async p=>({status:200,body:await req(p)});
    identity();report.liveControl=await measureLiveControl({request,instanceId:id,expectedPid:owned.pid});identity();
    report.liveControlSampleImplementation='isolated macOS libproc 120ms process delta and RSS; not system ps';
    report.liveControlListener=watch(owned.pid);
  }
  await req(`${uri}/actions`,{method:'POST',body:{action:'stop',graceful:true,timeoutMs:10000}});assert.equal(instances.get(id).state,'stopped');
} catch(error){report.error=String(error.stack??error).replaceAll(base,'<owned-temp>');process.exitCode=1;}
finally {
  try {
    if(id&&processManager.status(id).running){if(!owned)owned=row(id);identity();await processManager.stop(id,{graceful:true,timeoutMs:10000});}
    if(id)assert.equal(row(id),undefined);
    if(owned){assert.equal(watch(owned.pid),'');assert.equal(spawnSync(ownPs,['-p',String(owned.pid),'-o','lstart=']).status,1);}
    assert.equal(await netProbe('127.0.0.1',GAME),'ECONNREFUSED');
    for (const table of ['instance_operation_lock','instance_lock'])assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n,0);
    report.cleanupConfirmed=true;
  } catch(error){report.cleanupError=String(error.stack??error).replaceAll(base,'<owned-temp>');process.exitCode=1;}
  fs.writeFileSync(path.join(base,'report.json'),JSON.stringify(report,null,2)+'\n',{flag:'wx',mode:0o600});
  if(api.server.listening)await new Promise(resolve=>api.server.close(resolve));db.close();
  console.log(JSON.stringify({ok:Boolean(report.ready&&!report.error&&report.cleanupConfirmed),report:path.join(base,'report.json')}));
}
