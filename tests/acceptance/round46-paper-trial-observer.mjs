// Explicit isolated real Paper migration trial; not a production wiring or publish.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, spawnSync, spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const PORT=40046;
const VANILLA_SHA='c03fa6f39daa69ddf413c965a3a83084db746a7a138ce535a693293b5472d363';
const PAPER_SHA='cabed3ae77cf55deba7c7d8722bc9cfd5e991201c211665f9265616d9fe5c77b';
const LINEAGE_SHA='05633108062debd67201c4330fe6d182d34d93096955249bb66ccab06a1905e8';
const WORLD_SHA='4e09235deb54c884188e1775f3d3e05b765bfcfff21629da57dd84a919ab7a68';
const hash=b=>createHash('sha256').update(b).digest('hex');
function digest(file, size, sha) {
  const st=fs.lstatSync(file);assert.ok(st.isFile()&&!st.isSymbolicLink()&&st.nlink===1);
  if(size!==undefined)assert.equal(st.size,size);assert.ok(st.size<=55*1024**2);
  const observed=hash(fs.readFileSync(file));assert.equal(observed,sha);return observed;
}
function lsof(...args){
  const r=spawnSync('/usr/sbin/lsof',['-nP',...args,'-Fn'],{encoding:'utf8',timeout:2500});
  assert.equal(r.error,undefined);assert.equal(r.stderr,'');assert.ok([0,1].includes(r.status));return r.stdout.trim();
}
const portFields=()=>lsof(`-iTCP:${PORT}`,'-sTCP:LISTEN');
function connect(host,port){return new Promise(resolve=>{
  const s=net.connect(port,host);s.once('connect',()=>{s.destroy();resolve('CONNECTED');});
  s.once('error',e=>resolve(e.code));s.setTimeout(1200,()=>{s.destroy();resolve('TIMEOUT');});
});}
export async function observePaperTrial({base,candidateRoot,migrationId,instanceId,operationId,runtimeSnapshot,
  proveSourceAfter, worldCopyProof, attachEvidence, inspectOldArtifact, bootId= randomUUID()}) {
  const report={purpose:'authorized isolated same-game-version Paper migration trial',publication:false,standaloneDiagnostic:true,worldCopyProof,network:{wildcardGuarantee:false}};
  const root=fileURLToPath(new URL('../../',import.meta.url));
  const jar=path.join(candidateRoot,'server/server.jar');
  assert.equal(fs.realpathSync(candidateRoot),candidateRoot);assert.ok(candidateRoot.startsWith(base+path.sep));
  assert.equal(path.basename(candidateRoot),migrationId);
  const owner=JSON.parse(fs.readFileSync(path.join(candidateRoot,'owner.json'),'utf8'));
  assert.equal(owner.migrationId,migrationId);assert.equal(owner.instanceId,instanceId);
  assert.equal(report.network.egressProbe=await connect('192.0.2.1',443),'EPERM');
  assert.equal(portFields(),'');assert.equal(await connect('127.0.0.1',PORT),'ECONNREFUSED');
  digest(jar,42781488,PAPER_SHA);assert.equal(fs.statSync(jar).mode&0o222,0);
  assert.equal(fs.realpathSync(runtimeSnapshot.absPath),runtimeSnapshot.absPath);
  digest(runtimeSnapshot.absPath,runtimeSnapshot.executableSize,runtimeSnapshot.runtimeSha256);
  assert.match(runtimeSnapshot.version,/^17\./);
  const cacheDir=path.join(candidateRoot,'cache');fs.mkdirSync(cacheDir,{mode:0o700});
  const upstream=path.join(root,'.local/acceptance/artifacts/vanilla-1.20.4/server.jar');
  digest(upstream,49150256,VANILLA_SHA);
  const downloadContext=execFileSync('/usr/bin/unzip',['-p',jar,'META-INF/download-context'],{encoding:'utf8',timeout:5000}).trim();
  assert.equal(downloadContext,`${VANILLA_SHA}\thttps://piston-data.mojang.com/v1/objects/8dd1a28015f51b1803213892b50b7b4fc76e594d/server.jar\tmojang_1.20.4.jar`);
  const cached=path.join(cacheDir,'mojang_1.20.4.jar');fs.copyFileSync(upstream,cached,fs.constants.COPYFILE_EXCL);digest(cached,49150256,VANILLA_SHA);fs.chmodSync(cached,0o400);
  const props=`server-ip=127.0.0.1\nserver-port=${PORT}\nonline-mode=false\nenable-rcon=false\nenable-query=false\nwhite-list=true\nenforce-whitelist=true\nview-distance=3\nsimulation-distance=3\nlevel-name=world\n`;
  fs.writeFileSync(path.join(candidateRoot,'server.properties'),props,{flag:'wx',mode:0o600});
  fs.writeFileSync(path.join(candidateRoot,'eula.txt'),'# Explicit user authorization, isolated Round46 trial only\neula=true\n',{flag:'wx',mode:0o400});
  fs.writeFileSync(path.join(candidateRoot,'whitelist.json'),'[]\n',{flag:'wx',mode:0o600});
  report.propertiesSha256=hash(props);report.paperclipInput={sha256:VANILLA_SHA,size:49150256};
  const ps=path.join(base,'bin/ps');
  const startedAtMs=Date.now();let log='',stdout='',limit=false,closed=false,exit,readiness=null,lastPidStart=null,listenerFields=null,cwdFields=null;
  const child=spawn(runtimeSnapshot.absPath,['-Xms256m','-Xmx1024m','-Djava.net.preferIPv4Stack=true','-jar','server/server.jar','nogui'],{cwd:candidateRoot,stdio:['pipe','pipe','pipe'],env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin',HOME:process.env.HOME,TMPDIR:process.env.TMPDIR,LANG:'en_US.UTF-8',LC_ALL:'en_US.UTF-8',TZ:'UTC'}});
  assert.ok(Number.isInteger(child.pid)&&child.pid>0);
  const done=new Promise(resolve=>{let error=null;child.once('error',e=>{error=String(e.code??e.message)});child.once('close',(code,signal)=>{closed=true;exit={code,signal,error};resolve(exit);});});
  child.stdin.on('error',()=>{});
  function add(bytes){if(log.length+bytes.length>1024*1024){limit=true;return;}log+=bytes.toString('utf8');}
  child.stdout.on('data',bytes=>{add(bytes);if(!limit)stdout+=bytes.toString('utf8');});child.stderr.on('data',add);
  const startIdentity=()=>execFileSync(ps,['-p',String(child.pid),'-o','lstart='],{encoding:'utf8',timeout:2000}).trim();
  function signalOwned(sig){if(!closed){assert.ok(lastPidStart);assert.equal(startIdentity(),lastPidStart);assert.ok(lsof('-a','-p',String(child.pid),'-d','cwd').split('\n').includes(`n${candidateRoot}`));child.kill(sig);}}
  try {
    const end=Date.now()+120000;
    while(!closed&&!limit&&Date.now()<end){
      const observed=startIdentity();assert.ok(observed);if(lastPidStart)assert.equal(observed,lastPidStart);else lastPidStart=observed;
      const observedFields=lsof('-a','-p',String(child.pid),'-iTCP','-sTCP:LISTEN');
      const names=observedFields.split('\n').filter(l=>l.startsWith('n'));
      if(names.length)assert.deepEqual(names,[`n127.0.0.1:${PORT}`]);
      const line=stdout.split('\n').find(l=>/^\[\d{2}:\d{2}:\d{2} INFO\]: Done \([^)]+\)! For help, type "help"/.test(l));
      if(line&&names.length){
        listenerFields=observedFields;
        cwdFields=lsof('-a','-p',String(child.pid),'-d','cwd');assert.ok(cwdFields.split('\n').includes(`n${candidateRoot}`));
        assert.equal(await connect('127.0.0.1',PORT),'CONNECTED');assert.equal(startIdentity(),lastPidStart);
        assert.match(log,/(?:Loading Paper|This server is running Paper|Starting minecraft server version)\s*.*1\.20\.4/i);
        assert.match(log,/Preparing (?:level|start region)/i);
        readiness={kind:'mc-ready',source:'server-stdout',levelReady:true,observedAtMs:Date.now(),line};break;
      }
      await delay(200);
    }
    assert.ok(readiness,'no exact Paper Done/parser/listener observation');
  } catch(error){report.trialError=String(error.stack??error).replaceAll(base,'<owned-root>');}
  finally {
    if(!closed)child.stdin.write('stop\n');
    let waitTimer;
    try{await Promise.race([done,new Promise(resolve=>{waitTimer=setTimeout(resolve,20000);})]);}finally{clearTimeout(waitTimer);}
    if(!closed){signalOwned('SIGTERM');let t;try{await Promise.race([done,new Promise(resolve=>{t=setTimeout(resolve,5000);})]);}finally{clearTimeout(t);}}
    if(!closed){signalOwned('SIGKILL');await done;}
    assert.equal(portFields(),'');
    assert.equal(spawnSync(ps,['-p',String(child.pid),'-o','lstart=']).status,1);
    report.exit={...exit,pid:child.pid,lastPidStart,portsReleased:true};
    report.log=log.replaceAll(base,'<owned-root>');
    fs.writeFileSync(path.join(base,'trial-observed.json'),JSON.stringify(report,null,2)+'\n',{flag:'wx',mode:0o600});
  }
  assert.ok(!report.trialError,report.trialError);assert.deepEqual(exit,{code:0,signal:null,error:null});
  assert.match(log,/Stopping server/);assert.ok(!limit);assert.equal(typeof proveSourceAfter,'function');
  const sourceUnchanged=await proveSourceAfter();assert.ok(sourceUnchanged);report.sourceSnapshotUnchanged=true;
  digest(jar,42781488,PAPER_SHA);digest(runtimeSnapshot.absPath,runtimeSnapshot.executableSize,runtimeSnapshot.runtimeSha256);
  const evidence={evidenceId:randomUUID(),migrationId,instanceId,operationId,
    candidate:{sha256:PAPER_SHA,fileSha256:PAPER_SHA,size:42781488,cwdId:migrationId},
    runtime:{runtimeId:runtimeSnapshot.runtimeId,version:runtimeSnapshot.version,snapshot:runtimeSnapshot},
    process:{runId:randomUUID(),bootId,pid:child.pid,startedAtMs,cwdOwned:true,cwdId:migrationId,startIdentity:lastPidStart,cwdFields:cwdFields.replaceAll(candidateRoot,'<candidate-scratch>')},
    port:{id:`paper-trial:${PORT}`,port:PORT,loopback:true,listenerFields},readiness,worldSourceSha256:WORLD_SHA,logSha256:hash(report.log)};
  if(inspectOldArtifact){
    const {oldReceiptId,oldJarSha256,oldJarSize}=await inspectOldArtifact();
    Object.assign(evidence,{oldReceiptId,oldJarSha256,oldJarSize});
  }
  evidence.evidenceSha256=hash(JSON.stringify(evidence));
  report.attestation=await attachEvidence(evidence);
  report.observedEvidence={...evidence,runtime:{runtimeId:evidence.runtime.runtimeId,version:evidence.runtime.version,snapshotSha256:hash(JSON.stringify(runtimeSnapshot)),executableSha256:runtimeSnapshot.runtimeSha256}};
  return report;
}
export function validateTrialInvocation(args){
  assert.equal(args.length,3);assert.equal(args[0],'--authorized-same-version-paper-trial');
  const base=args[1];assert.equal(fs.realpathSync(base),base);assert.equal(fs.realpathSync(os.tmpdir()),path.join(base,'tmp'));
  assert.match(base,/\/mc001-r46-paper-[A-Za-z0-9]+$/);assert.equal(process.env.HOME,path.join(base,'home'));
  assert.equal(process.env.PATH.split(':')[0],path.join(base,'bin'));
  assert.deepEqual(fs.readdirSync(base).sort(),['bin','home','profile.sb','tmp']);
  const expected=`(version 1)\n(allow default)\n(deny file-write*)\n(allow file-write* (subpath "${base}") (literal "/dev/null"))\n(deny network*)\n(allow network-bind (local tcp "localhost:${PORT}"))\n(allow network-inbound (local tcp "localhost:${PORT}"))\n(allow network-outbound (remote tcp "localhost:${PORT}"))\n`;
  assert.equal(args[2],path.join(base,'profile.sb'));assert.equal(fs.readFileSync(args[2],'utf8'),expected);
  const lineageRoot=fileURLToPath(new URL('../../.local/acceptance/round45-frozen-world-Zgr2gL/',import.meta.url));
  const lineageFile=path.join(lineageRoot,'lineage.json');digest(lineageFile,undefined,LINEAGE_SHA);
  return {base,lineageRoot,lineageFile,worldTreeSha:WORLD_SHA};
}
