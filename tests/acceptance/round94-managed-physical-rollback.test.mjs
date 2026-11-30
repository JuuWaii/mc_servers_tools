// Actual APFS namespace transitions on owned disposable trees with SQLite still old.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {execFileSync,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {openDatabase} from '../../backend/db/database.js';
import {InstanceLocks} from '../../backend/runtime/instance-locks.js';
import {persistGenerationIntent,appendGenerationPhase,readGenerationPhases} from '../../backend/runtime/new-instance-generation-journal.js';
import {evaluateGenerationStartupGate} from '../../backend/runtime/generation-startup-gate.js';
import {captureManagedGenerationPrecommit} from '../../backend/runtime/generation-managed-precommit.js';
import {buildGenerationBindingRecord,encodeGenerationBindingRecord} from '../../backend/runtime/generation-binding-record-codec.js';
import {persistGenerationBindingRecord} from '../../backend/runtime/generation-binding-record-store.js';
import {collectGenerationTreeBaseline} from '../../backend/runtime/generation-tree-baseline.js';
import {summarizeManagedGenerationTree} from '../../backend/runtime/generation-managed-baseline-envelope.js';
import {planManagedFsTransition} from '../../backend/runtime/generation-managed-fs-transition.js';
import {buildManagedRollbackCompletion} from '../../backend/runtime/generation-managed-rollback-completion.js';
import {persistManagedRollbackMarker,readManagedRollbackMarker} from '../../backend/runtime/generation-rollback-marker-store.js';
import {verifyManagedRollbackMarker} from '../../backend/runtime/generation-rollback-marker-verifier.js';
import {finalizeManagedRollbackDb} from '../../backend/runtime/generation-managed-rollback-db-finalizer.js';
import {preflightManagedForwardPublication} from '../../backend/runtime/generation-forward-preflight.js';
import {commitManagedForwardPublicationDb} from '../../backend/runtime/generation-managed-forward-commit.js';
import {MigrationService} from '../../backend/runtime/migration-service.js';
import {recordObservedMigrationTrial,assertObservedMigrationTrialReceipt} from '../../backend/runtime/migration-trial-recorded-bridge.js';
import {MigrationRuntimeBinding} from '../../backend/runtime/migration-runtime-binding.js';
import {InstanceRepository,JavaBindingRepository,RuntimeRepository,AuditRepository} from '../../backend/db/repositories.js';
import {EventBus} from '../../backend/server/events.js';
import {readWorldDataVersion} from './round78-paper-upgrade-worlds.mjs';
import {seedVanillaWorld} from './round108-seed-vanilla-world.mjs';
import {startPublishedCopy} from './round113-published-copy-start.mjs';
import {prepareStartAttempt,claimStartAttempt} from '../../backend/runtime/start-attempt-ledger.js';
import {buildMigrationTrialProperties} from '../../backend/runtime/migration-service.js';
import {classifyPublishedTrialProperties} from '../../backend/runtime/trial-scratch-properties-classifier.js';
import {planTrialLaunchConfigReconciliation} from '../../backend/runtime/trial-launch-config-reconciliation.js';
import {writePhysicalLaunchProperties,LAUNCH_PROPERTIES_WRITER_FAILURES} from '../../backend/runtime/physical-launch-properties-writer.js';
import {verifyOneLeafTransition} from '../../backend/runtime/generation-one-leaf-transition-verifier.js';
import {buildFirstLaunchConfigEvidence} from '../../backend/runtime/first-launch-config-evidence-codec.js';
import {persistFirstLaunchConfigEvidence,readFirstLaunchConfigEvidence} from '../../backend/runtime/first-launch-config-evidence-store.js';
import {isPortAvailable} from '../../backend/runtime/isolation.js';
import {ProcessManager} from '../../backend/runtime/process-manager.js';
import {CoreReceiptStore} from '../../backend/runtime/core-receipts.js';
import {publishPreparedManagedGeneration} from '../../backend/runtime/managed-generation-publisher.js';
import {armConsent, recordConsent} from '../../backend/runtime/eula-consent.js';
import {observeFirstLaunchConfig} from '../../backend/runtime/first-launch-config-cold-observation.js';

const migrations=fileURLToPath(new URL('../../backend/db/migrations/',import.meta.url));
const src=fileURLToPath(new URL('./round94-macos-exclusive-dir-rename.c',import.meta.url));
const U=n=>`01a00000-0000-7000-8000-${String(n).padStart(12,'0')}`;
const sha=b=>createHash('sha256').update(b).digest('hex');
const pairOf=p=>{const s=fs.lstatSync(p);return [s.dev,s.ino];};

const javaFixture=fileURLToPath(new URL('../../.local/managed-jdks/temurin-21/Contents/Home/bin/java',import.meta.url));
const vanillaFixture=fileURLToPath(new URL('../../.local/acceptance/artifacts/vanilla-1.21.3/server.jar',import.meta.url));
const peerJar=fileURLToPath(new URL('../../.local/acceptance/artifacts/vanilla-1.20.4/server.jar',import.meta.url));
const peerJava=fileURLToPath(new URL('../../.local/managed-jdks/temurin-17/Contents/Home/bin/java',import.meta.url));
const vanillaSource='https://piston-data.mojang.com/v1/objects/45810d238246d90e811d896f87b14695b7fb6839/server.jar';
const purpurFixture=fileURLToPath(new URL('../../.local/acceptance/artifacts/purpur-1.21.4-2416/server.jar',import.meta.url));
const vanillaDependency=fileURLToPath(new URL('../../.local/acceptance/artifacts/vanilla-1.21.4/server.jar',import.meta.url));
for(const variant of ['rollback','success','uncertain','publisher','publisher-rollback','publisher-postcommit-hold']){const forwardCommit=variant!=='rollback';test(forwardCommit?`R112 real Vanilla→Purpur and first-launch config ${variant}`:'R94 real macOS exclusive switch and reverse under unchanged old DB; journal never authorizes start',{timeout:240000,skip:process.platform!=='darwin'||(variant.startsWith('publisher')&&process.arch!=='arm64')||(forwardCommit&&![javaFixture,vanillaFixture,purpurFixture,vanillaDependency,...(variant==='success'?[peerJar,peerJava]:[])].every(p=>fs.existsSync(p)))},async()=>{
  const dataDir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mc001-r94-physical-')));
  let db;
  try{
    const bin=path.join(dataDir,'rename-test');execFileSync('/usr/bin/clang',['-std=c11','-Wall','-Wextra','-Werror','-o',bin,src]);
    const [instanceId,nonce,oldGenerationId,newGenerationId,oldReceiptId,newReceiptId,migrationId,peer]=Array.from({length:8},(_,i)=>U(i+1));
    const active=path.join(dataDir,'instances',instanceId),candidate=path.join(dataDir,'generation-staging',instanceId,nonce),retained=path.join(dataDir,'generations',instanceId,`old-${nonce}`),other=path.join(dataDir,'instances',peer),journalParent=path.join(dataDir,'generation-journal');
    for(const dir of [active,candidate,other])fs.mkdirSync(path.join(dir,'server'),{recursive:true,mode:0o700});
    fs.mkdirSync(path.dirname(retained),{recursive:true,mode:0o700});fs.mkdirSync(journalParent,{mode:0o700});
    const oldData=forwardCommit?fs.readFileSync(vanillaFixture):'old test payload',newData=forwardCommit?fs.readFileSync(purpurFixture):'candidate test payload';
    if(forwardCommit){assert.equal(oldData.length,56122038);assert.equal(createHash('sha1').update(oldData).digest('hex'),'45810d238246d90e811d896f87b14695b7fb6839');assert.equal(sha(oldData),'e153b89b02c0839cdf5e8c1d57c80dd42a3fffb80c60817632080c041bf8afb5');assert.equal(sha(newData),'5d5e7fbac52581f468768260a6ca3fa5879dcb7839ecf2bfbba342a1c639793d');}
    for(const [root,value] of [[active,oldData],[candidate,newData],[other,'protected B']]){
      fs.writeFileSync(path.join(root,'server/server.jar'),value);fs.mkdirSync(path.join(root,'empty'));
    }
    db=openDatabase(path.join(dataDir,'data/mc001.sqlite'),migrations);const time=Date.now();
    const addInst=db.prepare(`INSERT INTO instance (id,name,mc_version,core,root_dir,state,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?,?,?,?)`);
    const sourceVersion=forwardCommit?'1.21.3':'1.21.4',sourceCore=forwardCommit?'vanilla':'paper';
    const levelVersion=root=>readWorldDataVersion(fs.readFileSync(path.join(root,'world','level.dat')));
    let seedDigest;
    addInst.run(instanceId,'R94-A',sourceVersion,sourceCore,active,'stopped',time,time);addInst.run(peer,'R94-B','1.21.4','paper',other,'stopped',time,time);
    db.prepare(`INSERT INTO instance_core_receipt (id,instance_id,receipt_version,provider,instance_core,game_version,artifact_sha256,artifact_size,artifact_path_relative,artifact_source_url,installer_version,status,migration_id,created_at_ms,superseded_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`).run(oldReceiptId,instanceId,1,forwardCommit?'mojang':'paper',sourceCore,sourceVersion,sha(oldData),oldData.length,'server/server.jar',forwardCommit?vanillaSource:'https://example.invalid/old.jar','r94-test','active',null,time);
    db.prepare(`INSERT INTO instance_migration (id,instance_id,from_mc_version,from_core,from_core_version,to_mc_version,to_core,to_core_version,state,candidate_dir,backup_dir,compatibility_json,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(migrationId,instanceId,sourceVersion,sourceCore,sourceVersion,'1.21.5','paper','1.21.5','prepared',candidate,null,'{}',time,time);
    if(forwardCommit) {
      const javaPath=fs.realpathSync(javaFixture);
      const probe=spawnSync(javaPath,['-XshowSettings:properties','-version'],{encoding:'utf8'});
      assert.equal(probe.status,0,probe.stderr);assert.match(probe.stderr,/java\.version = 21\./);assert.match(probe.stderr,/os\.arch = aarch64/);
      const version=probe.stderr.match(/java\.version = ([^\s]+)/)[1],vendor=probe.stderr.match(/java\.vendor = (.+)/)[1].trim();
      const hash=sha(fs.readFileSync(javaPath)); // actual launcher bytes, not archive provenance
      assert.equal(hash,'0f642542ea1f0be6957557c0db96653ec128113bb5a4aaa7c2534d1d72ddb51f');
      let sourcePort;
      for(let port=39107;port<39128;port++)if(await isPortAvailable(port)){sourcePort=port;break;}
      assert.ok(sourcePort);
      db.prepare('UPDATE instance SET server_port=? WHERE id=?').run(sourcePort,instanceId);
      await seedVanillaWorld(active,javaPath,sourcePort);assert.equal(levelVersion(active),4082);
      seedDigest=sha(fs.readFileSync(path.join(active,'world','level.dat')));
      fs.cpSync(path.join(active,'world'),path.join(candidate,'world'),{recursive:true,errorOnExist:true,force:false});
      assert.equal(sha(fs.readFileSync(path.join(candidate,'world','level.dat'))),seedDigest);
      db.prepare(`INSERT INTO runtime_java (id,kind,vendor,version_text,major,arch,abs_path,real_path,sha256,verified_at_ms,state,pinned_by_user,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(U(10),'managed',vendor,version,21,'arm64',javaPath,javaPath,hash,time,'active',1,time,time);
      db.prepare(`INSERT INTO instance_java_binding (id,instance_id,runtime_id,resolved_abs_path,resolved_vendor,resolved_version,resolved_arch,resolved_at_ms,activated_at_ms,checksum) VALUES (?,?,?,?,?,?,?,?,?,?)`).run(U(11),instanceId,U(10),javaPath,vendor,version,'arm64',time,time,hash);
      db.prepare('UPDATE instance SET java_binding_id=? WHERE id=?').run(U(11),instanceId);
    }
    const lock={operationId:U(9),purpose:'core-write'};
    db.prepare(`INSERT INTO instance_migration_txn (migration_id,phase,provider,target_core,target_version,artifact_sha256,artifact_size,artifact_source_url,candidate_jar_sha256,old_receipt_id,new_receipt_id,operation_id,commit_nonce,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(migrationId,'trial_attested','paper','paper','1.21.5',sha(newData),newData.length,'https://fill-data.papermc.io/v1/objects/synthetic/new.jar',sha(newData),oldReceiptId,newReceiptId,lock.operationId,null,time,time);
    if(forwardCommit){
      const trialRoot=candidate;
      const baseJar=fs.readFileSync(vanillaDependency);
      assert.equal(sha(baseJar),'1066970b09e9c671844572291c4a871cc1ac2b85838bf7004fa0e778e10f1358');
      fs.mkdirSync(path.join(trialRoot,'cache'));fs.writeFileSync(path.join(trialRoot,'cache','mojang_1.21.4.jar'),baseJar);
      db.prepare("UPDATE instance_migration SET candidate_dir=?,artifact_json=?,to_mc_version='1.21.4',to_core='purpur',to_core_version='2416' WHERE id=?").run(trialRoot,JSON.stringify({sha256:sha(newData),size:newData.length,source:'purpur'}),migrationId);
      db.prepare("UPDATE instance_migration_txn SET phase='candidate_ready',provider='purpur',target_core='purpur',target_version='1.21.4',artifact_source_url='https://api.purpurmc.org/v2/purpur/1.21.4/2416/download' WHERE migration_id=?").run(migrationId);
    }
    const locks=new InstanceLocks({db,ownerPid:process.pid,bootId:'r94-physical',leaseMs:180000});
    const lease=await locks.acquire(instanceId,lock);const lockToken=lease.ownerToken;
    const peerBeforeTrial=summarizeManagedGenerationTree({baseline:await collectGenerationTreeBaseline({root:other})});
    const peerDbBeforeTrial=db.prepare('SELECT * FROM instance WHERE id=?').get(peer);
    if (variant.startsWith('publisher')) {
      const instances = new InstanceRepository(db);
      const bindings = new JavaBindingRepository(db);
      const migrationService = new MigrationService({db,instances,bindings,locks,dataDir,
        audit:new AuditRepository(db),bus:new EventBus({bufferSize:50}),legacyDirectoryConfirm:false});
      const runtimeBinding = new MigrationRuntimeBinding({db,instances,bindings,runtimes:new RuntimeRepository(db),locks});
      const activeEula = path.join(active,'eula.txt');
      const {nonce:consentNonce,phrase:confirmation} = armConsent(db,instanceId);
      recordConsent(db,instanceId,{nonce:consentNonce,confirmation,eulaPath:activeEula});
      assert.throws(() => migrationService.confirm(instanceId,migrationId),
        error => error.details?.code === 'MANAGED_GENERATION_PUBLICATION_REQUIRED');
      await assert.rejects(() => migrationService.trial(instanceId,migrationId,{eulaAccepted:true,trustJar:true}),
        error => error.details?.code === 'MANAGED_GENERATION_PUBLICATION_REQUIRED');
      const original = summarizeManagedGenerationTree({baseline:await collectGenerationTreeBaseline({root:active})});
      const trialOpts = {db,dataDir,instanceId,migrationId,nonce,locks,lockToken,lock,migrationService,runtimeBinding,
        trustJar:true,nativeExecutable:bin};
      db.prepare('INSERT INTO instance_lock(instance_id,owner_pid,acquired_at_ms) VALUES (?,?,?)').run(instanceId,process.pid,time);
      try {
        await assert.rejects(() => publishPreparedManagedGeneration(trialOpts),
          error => error.details?.code === 'GENERATION_PUBLICATION_NOT_PREPARED');
        assert.equal(fs.existsSync(path.join(candidate,'tmp')),false);
      } finally {
        db.prepare('DELETE FROM instance_lock WHERE instance_id=?').run(instanceId);
      }
      if (variant === 'publisher-rollback') {
        db.exec(`CREATE TEMP TRIGGER fail_publish BEFORE INSERT ON main.instance_core_receipt
          WHEN NEW.status='active' BEGIN SELECT RAISE(ABORT, 'forced receipt failure'); END`);
        await assert.rejects(() => publishPreparedManagedGeneration(trialOpts),
          error => error.details?.code === 'GENERATION_PUBLICATION_ROLLED_BACK');
        assert.equal(migrationService.get(migrationId).state,'rolled_back');
        assert.deepEqual(summarizeManagedGenerationTree({baseline:await collectGenerationTreeBaseline({root:active})}),original);
        assert.ok(fs.existsSync(candidate));
        assert.equal(fs.existsSync(retained),false);
        assert.equal(db.prepare("SELECT id FROM instance_core_receipt WHERE instance_id=? AND status='active'").get(instanceId).id,oldReceiptId);
      } else {
        const postCommitHold = variant === 'publisher-postcommit-hold';
        if (postCommitHold) {
          db.exec(`CREATE TEMP TRIGGER fail_config_evidence BEFORE INSERT ON main.instance_migration_first_launch_config_evidence
            BEGIN SELECT RAISE(ABORT, 'forced configuration evidence failure'); END`);
          await assert.rejects(() => publishPreparedManagedGeneration(trialOpts),
            error => error.details?.code === 'GENERATION_PUBLICATION_RECOVERY_REQUIRED');
        } else {
          const result = await publishPreparedManagedGeneration(trialOpts);
          assert.equal(result.status,'managed_generation_published');
          assert.equal(result.receiptId,newReceiptId);
          assert.equal(result.instanceId,instanceId);
        }
        assert.equal(db.prepare("SELECT id FROM instance_core_receipt WHERE instance_id=? AND status='active'").get(instanceId).id,newReceiptId);
        assert.equal(migrationService.get(migrationId).state,'switched');
        assert.throws(() => migrationService.rollback(instanceId,migrationId),
          error => error.details?.code === 'MANAGED_GENERATION_RECOVERY_REQUIRED');
        assert.equal(fs.existsSync(candidate),false);
        assert.equal(fs.realpathSync(path.join(active,'tmp')),path.join(active,'tmp'));
        assert.equal(levelVersion(active),4189);
        assert.equal(levelVersion(retained),4082);
        assert.deepEqual(summarizeManagedGenerationTree({baseline:await collectGenerationTreeBaseline({root:retained})}),original);
        const phases = await readGenerationPhases({journalParent,instanceId,nonce});
        assert.deepEqual(phases.phases.map(p=>p.phase),['old_moved','new_installed','db_committed']);
        const java = db.prepare(`SELECT b.id AS bindingId,r.id AS runtimeId,r.major,r.version_text AS version,r.vendor,r.arch
          FROM instance_java_binding b JOIN runtime_java r ON r.id=b.runtime_id WHERE b.id=?`).get(U(11));
        const evidence = await observeFirstLaunchConfig({dataDir,instanceId,migrationId,nonce,java,
          expectedPhaseTailSha256:phases.phases.at(-1).sha256});
        assert.equal(evidence.matched,!postCommitHold,JSON.stringify(evidence));
        await lease.release();
        const manager = new ProcessManager({db,instances,bindings,locks,dataDir,
          audit:new AuditRepository(db),bus:new EventBus({bufferSize:50}),coreReceipts:new CoreReceiptStore({db})});
        const launch = {trustJar:true,coreReceiptId:newReceiptId};
        if (postCommitHold) {
          await assert.rejects(() => manager.start(instanceId,launch),
            error => error.details?.code === 'GENERATION_LAUNCH_UNPROVEN');
        } else {
          try {
            const child = await manager.start(instanceId,launch);
            const readRun = db.prepare('SELECT pid,ready FROM instance_generation_launch WHERE instance_id=?');
            for (let i=0;i<600&&readRun.get(instanceId)?.ready!==1;i++) {
              assert.equal(manager.status(instanceId).running,true);
              await delay(100);
            }
            assert.deepEqual({...readRun.get(instanceId)},{pid:child.pid,ready:1});
          } finally {
            if (manager.status(instanceId).running) await manager.stop(instanceId);
          }
        }
        assert.equal(await isPortAvailable(instances.get(instanceId).port),true);
      }
      assert.deepEqual(summarizeManagedGenerationTree({baseline:await collectGenerationTreeBaseline({root:other})}),peerBeforeTrial);
      assert.deepEqual(db.prepare('SELECT * FROM instance WHERE id=?').get(peer),peerDbBeforeTrial);
      assert.equal(db.prepare('SELECT 1 FROM instance_process WHERE instance_id=?').get(instanceId),undefined);
      return;
    }
    const {authority}=await persistGenerationIntent({journalParent,intent:{schemaVersion:1,instanceId,nonce,oldGenerationId,newGenerationId,oldReceiptId,newReceiptId,phase:'prepared'}});
    let trialProof,trialGeneration;
    if(forwardCommit){
      const instances=new InstanceRepository(db),bindings=new JavaBindingRepository(db);
      new MigrationRuntimeBinding({db,instances,bindings,runtimes:new RuntimeRepository(db),locks}).bind({migrationId,lockToken});
      const migrationService=new MigrationService({db,instances,bindings,locks,dataDir,audit:new AuditRepository(db),bus:new EventBus({bufferSize:50})});
      const trialRoot=candidate;
      fs.writeFileSync(path.join(trialRoot,'eula.txt'),'eula=true\n');
      const trial=await migrationService.trialWithEvidence({instanceId,migrationId,lockToken,generationNonce:nonce,input:{eulaAccepted:true,trustJar:true,holdMs:3000,readyTimeoutMs:105000}});
      assert.equal(trial.migration.trialQuality,'mc-ready');
      trialProof=await recordObservedMigrationTrial({migrationService,db,locks,lockToken,migrationId,evidenceId:trial.evidenceId});
      const trialReceipt=assertObservedMigrationTrialReceipt(trialProof,{db,locks,lockToken,migrationId,instanceId,operationId:lock.operationId,artifactSha256:sha(newData),artifactSize:newData.length,runtimeId:U(10)});
      trialGeneration=trialReceipt.generation;
      assert.equal(trialReceipt.readyKind,'mc-ready');assert.equal(trialGeneration.nonce,nonce);
      assert.equal(levelVersion(active),4082);assert.equal(levelVersion(candidate),4189);
      assert.equal(sha(fs.readFileSync(path.join(active,'world','level.dat'))),seedDigest);
    }
    const sample=await captureManagedGenerationPrecommit({db,dataDir,instanceId,nonce,migrationId,authority,locks,lockToken,lock});
    const record=buildGenerationBindingRecord(sample);const recordBytes=encodeGenerationBindingRecord(record);
    assert.equal(persistGenerationBindingRecord({dataDir,record,locks,lockToken,createParents:true}).status,'persisted');
    const keep=()=>['instance','instance_core_receipt','instance_migration','instance_migration_txn','instance_process'].map(t=>db.prepare(`SELECT * FROM ${t}`).all());
    const rows=keep();
    const inspect=async p=>{
      try{fs.lstatSync(p);}catch(e){if(e.code==='ENOENT')return null;throw e;}
      const {contentDigest,identityDigest}=summarizeManagedGenerationTree({baseline:await collectGenerationTreeBaseline({root:p})});
      return {contentDigest,identityDigest};
    };
    const bBefore=await inspect(other);
    assert.deepEqual(bBefore,{contentDigest:peerBeforeTrial.contentDigest,identityDigest:peerBeforeTrial.identityDigest});
    assert.deepEqual(db.prepare('SELECT * FROM instance WHERE id=?').get(peer),peerDbBeforeTrial);
    const snapshot=async phase=>({phase,dbMoved:false,active:await inspect(active),candidate:await inspect(candidate),retained:await inspect(retained)});
    const plans=async(mode,phase)=>planManagedFsTransition({recordBytes,mode,observed:await snapshot(phase),expectedMigrationId:migrationId,expectedIntentSha256:sample.intentSha256});
    const phase=label=>appendGenerationPhase({journalParent,instanceId,nonce,phase:label,authority});
    const gate=(id=instanceId)=>evaluateGenerationStartupGate({db,instanceId:id,journalRoot:journalParent});
    const doMove=({from,to})=>{
      const a=path.join(dataDir,from),b=path.join(dataDir,to);
      // Plans are observations only. This fixture additionally bounds each move
      // to three pre-created roles and checks the lease before every syscall.
      assert.ok([active,candidate,retained].includes(a)&&[active,candidate,retained].includes(b)&&a!==b);
      assert.equal(locks.assertOwned(instanceId,lockToken,{purpose:lock.purpose}).holderOperationId,lock.operationId);
      const ap=path.dirname(a),bp=path.dirname(b);
      const r=spawnSync(bin,[ap,...pairOf(ap),path.basename(a),...pairOf(a),bp,...pairOf(bp),path.basename(b)].map(String),{encoding:'utf8',timeout:10000});
      assert.equal(r.status,0,r.stdout+r.stderr);const body=JSON.parse(r.stdout);assert.equal(body.result,'moved');assert.equal(body.destParentFsync,true);
    };
    const initial=await snapshot('prepared');
    const forward=await plans('forward','prepared');assert.equal(forward.startAuthorized,false);assert.equal(forward.steps.length,2);
    doMove(forward.steps[0]);
    const beforeAppend=await plans('rollback','prepared');assert.equal(beforeAppend.steps.length,1);
    assert.equal((await gate()).status,'blocked');
    await phase('old_moved');
    doMove(forward.steps[1]);
    const beforeSecondAppend=await plans('rollback','old_moved');assert.equal(beforeSecondAppend.steps.length,2);
    const forwardTail=await phase('new_installed');
    const preflight=await preflightManagedForwardPublication({dataDir,instanceId,nonce,locks,lockToken,lock,authority,expectedPhaseTailSha256:forwardTail.phaseSha256});
    assert.equal(preflight.status,'managed_forward_preflight_observed');assert.equal(preflight.plan.stableIds.instanceId,instanceId);
    assert.equal(preflight.plan.stableIds.commitNonce,nonce);assert.equal(preflight.startAuthorized,false);
    assert.deepEqual(preflight.plan.pendingChecks,['JAVA_BINDING_NOT_CHECKED']);
    assert.deepEqual(keep(),rows);assert.deepEqual(await inspect(other),bBefore);
    await assert.rejects(()=>preflightManagedForwardPublication({dataDir,instanceId,nonce,locks,lockToken,lock,authority,expectedPhaseTailSha256:'f'.repeat(64)}),e=>e.code==='FORWARD_INSTALLED_PHASE_TAIL_MISMATCH');
    const installed=await gate();assert.equal(installed.status,'blocked');assert.equal(installed.db,'old');
    if(forwardCommit){
      const trialOpts={db,locks,lockToken,migrationId,instanceId,operationId:lock.operationId,artifactSha256:sha(newData),artifactSize:newData.length,runtimeId:U(10)};
      assert.deepEqual(await inspect(active),{contentDigest:trialGeneration.contentDigest,identityDigest:trialGeneration.identityDigest});
      assert.equal(levelVersion(active),4189);assert.equal(levelVersion(retained),4082);
      assert.deepEqual(await inspect(retained),initial.active);
      assert.equal(sha(fs.readFileSync(path.join(retained,'world','level.dat'))),seedDigest);
      const checked=await preflightManagedForwardPublication({dataDir,instanceId,nonce,locks,lockToken,lock,authority,expectedPhaseTailSha256:forwardTail.phaseSha256,expectedJavaBindingId:U(11)});
      assert.throws(()=>assertObservedMigrationTrialReceipt(trialProof,{...trialOpts,generation:{...trialGeneration,identityDigest:'e'.repeat(64)}}),e=>e.code==='TRIAL_RECORD_BRIDGE_GENERATION_MISMATCH');
      const commit=(proof=checked.proof,trial=trialProof)=>commitManagedForwardPublicationDb({db,proof,trialProof:trial,locks,lockToken,lock});
      assert.throws(()=>commit(checked.proof,null),e=>e.code==='FORWARD_COMMIT_TRIAL_PROOF_REQUIRED');
      assert.throws(()=>commit(checked.proof,{}),e=>e.code==='TRIAL_RECORD_BRIDGE_PROOF_INVALID');
      assert.deepEqual(keep(),rows);
      assert.throws(()=>commit({}),e=>e.code==='MANAGED_FORWARD_PREFLIGHT_PROOF_REQUIRED');
      db.exec(`CREATE TEMP TRIGGER fail_publish BEFORE INSERT ON main.instance_core_receipt WHEN NEW.status='active' BEGIN SELECT RAISE(ABORT, 'fixture insert denied'); END`);
      try{assert.throws(()=>commit(),/fixture insert denied/);assert.deepEqual(keep(),rows);}finally{db.exec('DROP TRIGGER fail_publish');}
      const evidenceRow=()=>db.prepare('SELECT payload_json,payload_sha256 FROM instance_migration_forward_evidence WHERE migration_id=?').get(migrationId);
      db.exec(`CREATE TEMP TRIGGER fail_evidence BEFORE INSERT ON main.instance_migration_forward_evidence BEGIN SELECT RAISE(ABORT, 'fixture evidence insert denied'); END`);
      try{assert.throws(()=>commit(),/fixture evidence insert denied/);assert.deepEqual(keep(),rows);assert.equal(evidenceRow(),undefined);}finally{db.exec('DROP TRIGGER fail_evidence');}
      const result=commit();assert.match(evidenceRow().payload_sha256,/^[a-f0-9]{64}$/);assert.equal(result.status,'forward_publication_committed');assert.equal(result.instanceId,instanceId);assert.equal(result.oneActiveReceipt,true);
      assert.deepEqual(db.prepare("SELECT id,status FROM instance_core_receipt WHERE instance_id=? ORDER BY id").all(instanceId).map(x=>[x.id,x.status]),[[oldReceiptId,'superseded'],[newReceiptId,'active']]);
      const published=db.prepare('SELECT core,mc_version,core_version,java_binding_id,root_dir FROM instance WHERE id=?').get(instanceId);
      assert.deepEqual({...published},{core:'purpur',mc_version:'1.21.4',core_version:'2416',java_binding_id:U(11),root_dir:active});
      assert.deepEqual(await inspect(other),bBefore);assert.deepEqual(keep()[0].filter(x=>x.id===peer),rows[0].filter(x=>x.id===peer));
      const between=await gate();assert.equal(between.status,'blocked');assert.equal(between.db,'new_committed');
      const javaFacts=db.prepare(`SELECT b.id AS bindingId,r.id AS runtimeId,r.major,r.version_text AS version,r.vendor,r.arch FROM instance_java_binding b JOIN runtime_java r ON r.id=b.runtime_id WHERE b.id=?`).get(U(11));
      const obsUrl=new URL('../../backend/runtime/generation-forward-terminal-observation.js',import.meta.url).href;
      const cold=(tail)=>{
        const r=spawnSync(process.execPath,['--input-type=module','-e',`import {observeManagedForwardTerminal as observe} from ${JSON.stringify(obsUrl)};console.log(JSON.stringify(await observe(JSON.parse(process.argv[1]))));`,JSON.stringify({dataDir,instanceId,nonce,java:javaFacts,expectedPhaseTailSha256:tail})],{encoding:'utf8',timeout:10000});
        assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout);
      };
      assert.equal(cold(forwardTail.phaseSha256).status,'forward_commit_phase_lag_hold');
      const terminal=await phase('db_committed');assert.equal((await gate()).reason,'FINALIZED_UNPROVEN');
      const expectedConfig=path.join(dataDir,'expected-live.properties');
      fs.writeFileSync(expectedConfig,'server-ip=127.0.0.1\nserver-port=25565\nonline-mode=true\n');
      const publishedPath=path.join(active,'server.properties');const configBytes=fs.readFileSync(publishedPath);
      const config=await classifyPublishedTrialProperties({publishedPath,expectedLivePath:expectedConfig});
      // Real servers rewrite the scratch properties and may add defaults. No
      // exact signature (or absence of it) may authorize production startup.
      assert.equal(config.startAuthorized,false);assert.equal(config.productionLaunchBlocked,true);
      assert.ok(config.differingKeys.includes('server-port'));assert.ok(config.differingKeys.includes('online-mode'));
      assert.deepEqual(fs.readFileSync(publishedPath),configBytes);
      const durablePath=path.join(retained,'server.properties'),durableBytes=fs.readFileSync(durablePath);
      const expectedInstancePort=db.prepare('SELECT server_port FROM instance WHERE id=?').get(instanceId).server_port;
      const configPlan=planTrialLaunchConfigReconciliation({durableBytes,trialBytes:configBytes,expectedInstancePort});
      assert.equal(configPlan.policy.compatible,true,JSON.stringify(configPlan.policy));
      assert.equal(configPlan.startAuthorized,false);assert.equal(configPlan.network.expanded,false);
      assert.ok(configPlan.network.trialDifferences.some(x=>x.key==='server-port'));
      assert.equal(configPlan.sourceSha256,sha(durableBytes));assert.equal(configPlan.trialSha256,sha(configBytes));
      assert.equal(configPlan.targetSha256,sha(configPlan.expectedLaunchBytes));
      assert.deepEqual(fs.readFileSync(durablePath),durableBytes);assert.deepEqual(fs.readFileSync(publishedPath),configBytes);
      db.close();db=null;
      const matched=cold(terminal.phaseSha256);assert.equal(matched.status,'forward_terminal_snapshot_matched',JSON.stringify(matched));assert.equal(matched.startAuthorized,false);assert.equal(matched.priorJavaLauncherBytesMatched,true);
      const mutateDb=openDatabase(path.join(dataDir,'data','mc001.sqlite'),migrations);
      try{
        const row=mutateDb.prepare('SELECT payload_json,payload_sha256 FROM instance_migration_forward_evidence WHERE migration_id=?').get(migrationId);
        mutateDb.prepare('DELETE FROM instance_migration_forward_evidence WHERE migration_id=?').run(migrationId);
        assert.equal(cold(terminal.phaseSha256).matched,false);
        mutateDb.prepare('INSERT INTO instance_migration_forward_evidence VALUES (?,?,?)').run(migrationId,row.payload_json,'e'.repeat(64));
        assert.equal(cold(terminal.phaseSha256).matched,false);
        mutateDb.prepare('UPDATE instance_migration_forward_evidence SET payload_sha256=? WHERE migration_id=?').run(row.payload_sha256,migrationId);
      }finally{mutateDb.close();}
      assert.equal(cold('e'.repeat(64)).matched,false);
      const configDb=openDatabase(path.join(dataDir,'data','mc001.sqlite'),migrations);
      try{
        db=configDb;
        // Use the original durable lease row from the same boot, not a fresh
        // migration authority. This remains isolated and cannot grant startup.
        const configLocks=new InstanceLocks({db:configDb,ownerPid:process.pid,bootId:'r94-physical',leaseMs:180000});
        const beforeConfig=await collectGenerationTreeBaseline({root:active});const beforeRows=keep();
        const options={dataDir,rootDir:active,instanceId,expectedRootDev:beforeConfig.rootIdentity.dev,expectedRootIno:beforeConfig.rootIdentity.ino,locks:configLocks,lockToken,lock,bytes:configPlan.expectedLaunchBytes,expectedCurrentSha256:configPlan.trialSha256};
        assert.throws(()=>writePhysicalLaunchProperties({...options,testFailBeforeRename:true}),e=>e.code===LAUNCH_PROPERTIES_WRITER_FAILURES.beforeRename);
        assert.deepEqual(await inspect(active),{contentDigest:trialGeneration.contentDigest,identityDigest:trialGeneration.identityDigest});
        assert.equal(cold(terminal.phaseSha256).matched,true);
        const configObsUrl=new URL('../../backend/runtime/first-launch-config-cold-observation.js',import.meta.url).href;
        const observeConfig=()=>{
          const input={dataDir,instanceId,nonce,migrationId,expectedPhaseTailSha256:terminal.phaseSha256,java:javaFacts};
          const r=spawnSync(process.execPath,['--input-type=module','-e',`import {observeFirstLaunchConfig as observe} from ${JSON.stringify(configObsUrl)};console.log(JSON.stringify(await observe(JSON.parse(process.argv[1]))));`,JSON.stringify(input)],{encoding:'utf8',timeout:18000});
          assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout);
        };
        if(variant==='uncertain'){
          assert.throws(()=>writePhysicalLaunchProperties({...options,testFailAfterRename:true}),e=>e.code===LAUNCH_PROPERTIES_WRITER_FAILURES.afterRenameUncertain&&e.replacementApplied===true);
        }else{
          const result=writePhysicalLaunchProperties(options);assert.equal(result.status,'replaced');assert.equal(result.fsyncDir,true);
        }
        assert.equal(sha(fs.readFileSync(publishedPath)),configPlan.targetSha256);
        assert.throws(()=>writePhysicalLaunchProperties(options),e=>e.code==='LAUNCH_CONFIG_CAS_MISMATCH');
        const afterConfig=await collectGenerationTreeBaseline({root:active});
        assert.deepEqual(afterConfig.entries.filter(e=>e.rel!=='server.properties'),beforeConfig.entries.filter(e=>e.rel!=='server.properties'));
        assert.deepEqual(afterConfig.rootIdentity,beforeConfig.rootIdentity);
        assert.equal(levelVersion(active),4189);assert.deepEqual(await inspect(retained),initial.active);assert.deepEqual(keep(),beforeRows);
        assert.equal(cold(terminal.phaseSha256).reasonCode,'FORWARD_TREE_STATE_UNPROVEN');
        assert.equal((await gate()).reason,'FINALIZED_UNPROVEN');
        assert.equal(observeConfig().matched,false,'new bytes without separate record remain unproven');
        if(variant==='success'){
          const projected=verifyOneLeafTransition({before:beforeConfig,after:afterConfig,expectedBeforeConfigSha256:configPlan.trialSha256,
            expectedAfterConfigSha256:configPlan.targetSha256,expectedBeforeConfigSize:configBytes.length,expectedAfterConfigSize:configPlan.targetBytesLength});
          const forward=configDb.prepare('SELECT payload_sha256 FROM instance_migration_forward_evidence WHERE migration_id=?').get(migrationId);
          const evidence=buildFirstLaunchConfigEvidence({evidenceId:U(12),instanceId,migrationId,nonce,originalOperationId:lock.operationId,
            forwardEvidenceSha256:forward.payload_sha256,phaseTailSha256:terminal.phaseSha256,sourceConfigSha256:configPlan.sourceSha256,sourceConfigSize:durableBytes.length,
            trialConfigSha256:configPlan.trialSha256,trialConfigSize:configBytes.length,targetConfigSha256:configPlan.targetSha256,targetConfigSize:configPlan.targetBytesLength,
            nonConfigDigest:projected.nonConfigDigest,root:afterConfig.rootIdentity,files:{count:afterConfig.fileCount,totalBytes:afterConfig.totalBytes},createdAtMs:Date.now()});
          const recorded=await persistFirstLaunchConfigEvidence({db:configDb,dataDir,evidence,locks:configLocks,lockToken});assert.equal(recorded.inserted,true);
          assert.equal(readFirstLaunchConfigEvidence({db:configDb,migrationId}).payloadSha256,recorded.payloadSha256);
          assert.deepEqual(keep(),beforeRows);
          const confirmed=observeConfig();assert.equal(confirmed.matched,true,JSON.stringify(confirmed));assert.equal(confirmed.startAuthorized,false);
          configDb.prepare('UPDATE instance SET server_port=? WHERE id=?').run(expectedInstancePort+1,instanceId);
          assert.equal(observeConfig().reason,'FIRST_LAUNCH_CONFIG_POLICY_MISMATCH');
          configDb.prepare('UPDATE instance SET server_port=? WHERE id=?').run(expectedInstancePort,instanceId);
          fs.writeFileSync(path.join(active,'unexpected-second-change'),'fixture drift');
          assert.equal(observeConfig().reason,'FIRST_LAUNCH_TREE_DELTA_MISMATCH');
          const drift=path.join(active,'unexpected-second-change');assert.equal(fs.realpathSync(drift),drift);fs.unlinkSync(drift);
          assert.equal(observeConfig().matched,true);assert.equal((await gate()).reason,'FINALIZED_UNPROVEN');
          const launchCopy=path.join(dataDir,'r113-first-start-copy');
          fs.cpSync(active,launchCopy,{recursive:true,errorOnExist:true,force:false});
          const copySnapshot=await inspect(launchCopy),publishedSnapshot=await inspect(active);
          assert.equal(copySnapshot.contentDigest,publishedSnapshot.contentDigest);
          assert.equal(levelVersion(launchCopy),4189);
          assert.equal((await configLocks.release(instanceId,lockToken)).released,true);
          const startLease=await configLocks.acquire(instanceId,{purpose:'start',operationId:U(13)});
          try{
            const args={db:configDb,instanceId,migrationId,configEvidenceSha256:recorded.payloadSha256,locks:configLocks,lockToken:startLease.ownerToken,attemptId:U(14)};
            prepareStartAttempt(args);claimStartAttempt(args);assert.throws(()=>claimStartAttempt(args));
            assert.equal((await gate()).reason,'FINALIZED_UNPROVEN');
          }finally{await startLease.release();}
          const peerCopy=path.join(dataDir,'r114-peer-vanilla-copy');
          fs.mkdirSync(path.join(peerCopy,'server'),{recursive:true});fs.copyFileSync(peerJar,path.join(peerCopy,'server/server.jar'));
          let secondaryPort;
          for(let port=39130;port<39150;port++)if(await isPortAvailable(port)){secondaryPort=port;break;}
          assert.ok(secondaryPort&&secondaryPort!==expectedInstancePort);
          const peerProps=buildMigrationTrialProperties(40099).replace('server-port=40099',`server-port=${secondaryPort}`);
          fs.writeFileSync(path.join(peerCopy,'server.properties'),peerProps);fs.writeFileSync(path.join(peerCopy,'eula.txt'),'eula=true\n');
          const dbChanges=()=>[configDb.prepare('PRAGMA data_version').get().data_version,
            configDb.prepare('SELECT total_changes() AS count').get().count];
          const changesBeforeStart=dbChanges();
          const firstStart=await startPublishedCopy({root:launchCopy,java:fs.realpathSync(javaFixture),port:expectedInstancePort,jarSha:sha(newData),
            javaSha:'0f642542ea1f0be6957557c0db96653ec128113bb5a4aaa7c2534d1d72ddb51f',configSha:configPlan.targetSha256,
            duringReady:probeA=>startPublishedCopy({root:peerCopy,java:fs.realpathSync(peerJava),port:secondaryPort,peerVanilla:true,
              jarSha:'c03fa6f39daa69ddf413c965a3a83084db746a7a138ce535a693293b5472d363',javaSha:'a4001ac9157c5dd98c05ae8eb04625e54f57e3ccb2f71ef448d14b4a6a709c2f',configSha:sha(peerProps),
              duringReady:async probeB=>{
                await Promise.all([probeA(),probeB()]);
                return {bothRespondedWhileRunning:true};
              }})});
          assert.deepEqual(dbChanges(),changesBeforeStart);
          assert.equal(levelVersion(launchCopy),4189);
          assert.deepEqual(await inspect(active),publishedSnapshot);assert.deepEqual(await inspect(retained),initial.active);assert.deepEqual(await inspect(other),bBefore);
          assert.deepEqual(keep(),beforeRows);assert.equal(observeConfig().matched,true);assert.equal((await gate()).reason,'FINALIZED_UNPROVEN');
          console.log('ROUND113-FIRST-START '+JSON.stringify({...firstStart,testOnlyCopy:true,productionStartAuthorized:false,liveTreeUnchanged:true,retainedAndPeerUnchanged:true,noProcessRows:true}));
        }else{
          assert.throws(()=>readFirstLaunchConfigEvidence({db:configDb,migrationId}),e=>e.code==='FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_NOT_FOUND');
        }
      }finally{configDb.close();db=null;}
      assert.deepEqual(await inspect(other),bBefore);
      console.log('ROUND108-PHYSICAL '+JSON.stringify({source:'Vanilla 1.21.3',target:'Purpur 1.21.4-2416',sourceDataVersion:4082,publishedDataVersion:4189,retainedSourceLevelBytesUnchanged:true,stableInstanceId:true,realRenames:2,failedReceiptInsertAtomic:true,newOnlyActive:true,peerTreeUnchanged:true,afterCommitStillBlocked:true,javaVerifiedBinary:true,realMinecraftCandidateTrial:true,sameTrialTreeContentAndIdentity:true,postCommitMinecraftStart:false}));
      return;
    }
    const back=await plans('rollback','new_installed');assert.equal(back.steps.length,2);for(const step of back.steps)doMove(step);
    const restored=await snapshot('new_installed');assert.deepEqual(restored.active,initial.active);assert.deepEqual(restored.candidate,initial.candidate);assert.equal(restored.retained,null);
    assert.deepEqual(await inspect(other),bBefore);assert.deepEqual(keep(),rows);
    const residual=await gate();assert.equal(residual.status,'blocked');assert.equal(residual.phase,'new_installed');assert.equal((await gate(peer)).status,'allow');
    // R95 attach a terminal observation without inventing a forward phase or
    // marking the SQL transaction rolled_back. The evidence remains separate.
    const phases=await readGenerationPhases({journalParent,instanceId,nonce,authority});
    const tx=db.prepare(`SELECT m.state,t.phase,t.commit_nonce,t.operation_id FROM instance_migration m JOIN instance_migration_txn t ON m.id=t.migration_id WHERE m.id=? AND m.instance_id=?`).get(migrationId,instanceId);
    const receipt=db.prepare(`SELECT id,artifact_sha256 AS artifactSha256,artifact_size AS artifactSize FROM instance_core_receipt WHERE instance_id=? AND status='active'`).get(instanceId);
    const count=db.prepare('SELECT count(*) AS n FROM instance_process WHERE instance_id=?').get(instanceId).n;
    const completion=buildManagedRollbackCompletion({recordBytes,terminalRollbackOperationId:lock.operationId,
      journal:{intentSha256:phases.intentSha256,lastPhaseSha256:phases.phases.at(-1).sha256,lastPhase:phases.latestPhase},
      db:{migrationId,operationId:tx.operation_id,migrationState:tx.state,txnPhase:tx.phase,commitNonce:tx.commit_nonce,oldReceipt:receipt,processRows:count},
      observed:{active:restored.active,candidate:restored.candidate,retained:restored.retained}});
    const marker=persistManagedRollbackMarker({dataDir,completion,locks,lockToken,lock});
    const cold=readManagedRollbackMarker({dataDir,instanceId,nonce});
    assert.equal(cold.status,'rollback_marker_read');assert.equal(cold.markerSha256,marker.markerSha256);
    assert.equal(cold.leaseHeld,false);assert.equal(cold.previousBinding.verified,false);assert.equal(cold.startAuthorized,false);
    const storeUrl=new URL('../../backend/runtime/generation-rollback-marker-store.js',import.meta.url).href;
    const child=spawnSync(process.execPath,['--input-type=module','-e',`import {readManagedRollbackMarker as read} from ${JSON.stringify(storeUrl)};const [dataDir,instanceId,nonce]=process.argv.slice(1);const r=read({dataDir,instanceId,nonce});console.log(JSON.stringify([r.markerSha256,r.leaseHeld,r.previousBinding.verified,r.startAuthorized]))`,dataDir,instanceId,nonce],{encoding:'utf8',timeout:10000});
    assert.equal(child.status,0,child.stderr);
    assert.deepEqual(JSON.parse(child.stdout),[marker.markerSha256,false,false,false]);
    assert.equal((await gate()).status,'blocked');assert.deepEqual(keep(),rows);assert.deepEqual(await inspect(other),bBefore);
    const proof=await verifyManagedRollbackMarker({dataDir,instanceId,nonce,locks,lockToken,lock});
    const finish=(p=proof.proof)=>finalizeManagedRollbackDb({db,dataDir,proof:p,locks,lockToken,lock});
    assert.throws(()=>finish({}),e=>e.code==='ROLLBACK_VERIFY_PROOF_INVALID');
    db.exec(`CREATE TEMP TRIGGER fail_txn_transition BEFORE UPDATE OF phase ON main.instance_migration_txn BEGIN SELECT RAISE(ABORT, 'fixture second update failed'); END`);
    try{assert.throws(()=>finish(),/fixture second update failed/);assert.deepEqual(keep(),rows);}
    finally{db.exec('DROP TRIGGER fail_txn_transition');}
    const terminal=finish();assert.equal(terminal.status,'rollback_db_finalized');assert.equal(terminal.startAuthorized,false);
    const after=keep();
    assert.deepEqual(after.slice(0,2),rows.slice(0,2));assert.deepEqual(after[4],rows[4]);
    assert.deepEqual(after[2].map(({state,updated_at_ms,...x})=>x),rows[2].map(({state,updated_at_ms,...x})=>x));
    assert.deepEqual(after[3].map(({phase,updated_at_ms,...x})=>x),rows[3].map(({phase,updated_at_ms,...x})=>x));
    assert.equal(after[2][0].state,'rolled_back');assert.equal(after[3][0].phase,'rolled_back');
    assert.equal((await gate()).status,'blocked');assert.deepEqual(await inspect(other),bBefore);
    db.close();db=null;
    const obsUrl=new URL('../../backend/runtime/generation-rollback-terminal-observation.js',import.meta.url).href;
    const observeCold=()=>{
      const r=spawnSync(process.execPath,['--input-type=module','-e',`import {observeManagedRollbackTerminal as observe} from ${JSON.stringify(obsUrl)};const [dataDir,instanceId,nonce]=process.argv.slice(1);console.log(JSON.stringify(await observe({dataDir,instanceId,nonce})))`,dataDir,instanceId,nonce],{encoding:'utf8',timeout:10000});
      assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout);
    };
    const restarted=observeCold();assert.equal(restarted.status,'rollback_terminal_observed',JSON.stringify(restarted));assert.equal(restarted.startAuthorized,false);
    fs.writeFileSync(path.join(candidate,'new-fixture-drift.txt'),'changed after restart');
    assert.equal(observeCold().matched,false);
    assert.deepEqual(await inspect(other),bBefore);
    console.log('ROUND97-PHYSICAL '+JSON.stringify({realRenames:4,failedTxnAtomic:true,rollbackDbFinalized:true,oldReceiptUnchanged:true,peerTreeUnchanged:true,partialJournalLagCovered:2,markerPersisted:true,coldNonAuthorizing:true,restoredButStartupBlocked:true,minecraft:false}));
  }finally{db?.close();if(fs.realpathSync(dataDir)===dataDir&&path.basename(dataDir).startsWith('mc001-r94-physical-'))fs.rmSync(dataDir,{recursive:true,force:true});}
});}
