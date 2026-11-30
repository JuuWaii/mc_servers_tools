// Read-only correlation of a recorded single-file delta with present bytes.
// A match neither repairs nor authorizes launch, and is not an atomic snapshot.
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {readFirstLaunchConfigEvidence} from './first-launch-config-evidence-store.js';
import {verifyManagedForwardTerminalDb} from './generation-forward-terminal-db.js';
import {collectGenerationTreeBaseline,recheckGenerationTreeBaseline} from './generation-tree-baseline.js';
import {projectCurrentLaunchConfigBaseline} from './generation-one-leaf-transition-verifier.js';
import {readGenerationBindingRecord} from './generation-binding-record-store.js';
import {summarizeManagedGenerationTree} from './generation-managed-baseline-envelope.js';
import {planTrialLaunchConfigReconciliation} from './trial-launch-config-reconciliation.js';
import {createHash} from 'node:crypto';
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const view=(matched,reason)=>Object.freeze({matched,reason,status:matched?'first_launch_config_snapshot_matched':'first_launch_config_unproven',
  noWrites:true,startAuthorized:false,authorization:false,filesystemAndSqlAtomic:false});
export async function inspectFirstLaunchConfig({dataDir,instanceId,nonce,migrationId,expectedPhaseTailSha256,java}={}){
  const sql=()=>verifyManagedForwardTerminalDb({dataDir,instanceId,nonce,expectedPhaseTailSha256,java});
  const readEvidence=()=>{
    const file=path.join(dataDir,'data','mc001.sqlite');
    const s=fs.lstatSync(file);if(!s.isFile()||s.nlink!==1||fs.realpathSync(file)!==file)throw new Error('db identity');
    const db=new DatabaseSync(file,{readOnly:true});
    try{
      db.exec('BEGIN');
      const evidence=readFirstLaunchConfigEvidence({db,migrationId});
      return {...evidence,serverPort:db.prepare('SELECT server_port FROM instance WHERE id=?').get(instanceId)?.server_port};
    }finally{db.close();}
  };
  try{
    const before=await sql();const stored=readEvidence();const r=stored.record;
    if(!before.terminal||!before.java.executableHashVerified||r.instanceId!==instanceId||r.nonce!==nonce||r.migrationId!==migrationId||before.migrationId!==migrationId||r.forwardEvidenceSha256!==before.forwardEvidence.digest||r.originalOperationId!==before.db.operationId||r.journal.phaseTailSha256!==expectedPhaseTailSha256)return view(false,'FIRST_LAUNCH_RECORD_UNBOUND');
    const activeRoot=path.join(dataDir,'instances',instanceId),retainedRoot=path.join(dataDir,'generations',instanceId,`old-${nonce}`);
    const staging=path.join(dataDir,'generation-staging',instanceId,nonce);
    const absent=()=>{try{fs.lstatSync(staging);return false;}catch(e){if(e.code==='ENOENT')return true;throw e;}};
    if(!absent())return view(false,'FIRST_LAUNCH_STAGING_PRESENT');
    const active=await collectGenerationTreeBaseline({root:activeRoot}),retained=await collectGenerationTreeBaseline({root:retainedRoot});
    const binding=readGenerationBindingRecord({dataDir,instanceId,nonce});
    const oldTree=summarizeManagedGenerationTree({baseline:retained});
    if(binding.recordSha256!==before.bindingSha256||oldTree.contentDigest!==binding.record.envelope.roles.old.contentDigest||oldTree.identityDigest!==binding.record.envelope.roles.old.identityDigest)return view(false,'FIRST_LAUNCH_RETAINED_DRIFT');
    const p=projectCurrentLaunchConfigBaseline(active),old=projectCurrentLaunchConfigBaseline(retained);
    if(!same(p.rootIdentity,r.root)||p.nonConfigDigest!==r.nonConfigDigest||p.targetConfig.sha256!==r.configs.targetSha256||p.targetConfig.size!==r.configs.targetSize||old.targetConfig.sha256!==r.configs.sourceSha256||old.targetConfig.size!==r.configs.sourceSize||active.fileCount!==r.files.count||active.totalBytes!==r.files.totalBytes)return view(false,'FIRST_LAUNCH_TREE_DELTA_MISMATCH');
    const readProperties=(root,observed)=>{
      const fd=fs.openSync(path.join(root,'server.properties'),fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
      try{
        const st=fs.fstatSync(fd);if(!st.isFile()||st.nlink!==1||st.size!==observed.size||st.size>64*1024)throw new Error('properties size');
        const bytes=Buffer.alloc(st.size);let n=0;while(n<bytes.length){const m=fs.readSync(fd,bytes,n,bytes.length-n,n);if(m<=0)throw new Error('properties EOF');n+=m;}
        if(createHash('sha256').update(bytes).digest('hex')!==observed.sha256)throw new Error('properties drift');
        return bytes;
      }finally{fs.closeSync(fd);}
    };
    const plan=planTrialLaunchConfigReconciliation({durableBytes:readProperties(retainedRoot,old.targetConfig),trialBytes:readProperties(activeRoot,p.targetConfig),expectedInstancePort:stored.serverPort});
    if(!plan.policy.compatible||plan.targetSha256!==r.configs.targetSha256)return view(false,'FIRST_LAUNCH_CONFIG_POLICY_MISMATCH');
    await recheckGenerationTreeBaseline({root:activeRoot,baseline:active});
    await recheckGenerationTreeBaseline({root:retainedRoot,baseline:retained});
    const finalSql=await sql(),latest=readEvidence();
    if(!absent()||!same(before,finalSql)||latest.payloadSha256!==stored.payloadSha256||latest.serverPort!==stored.serverPort)return view(false,'FIRST_LAUNCH_RECORD_DRIFT');
    return Object.freeze({ ...view(true,null), active, retained, bindingSha256: before.bindingSha256, configSha256: stored.payloadSha256, javaExecutableSha256: before.java.executableDigest });
  }catch{return view(false,'FIRST_LAUNCH_EVIDENCE_UNAVAILABLE');}
}

export async function observeFirstLaunchConfig(input) {
  const inspected = await inspectFirstLaunchConfig(input);
  return view(inspected.matched, inspected.reason);
}
