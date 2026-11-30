// Private cold content observation. A parse/cross-check is not authority, nor
// evidence of fsync after power loss; never used by startup/publication.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readGenerationPhases } from './new-instance-generation-journal.js';
import { collectGenerationPairBaseline } from './generation-tree-baseline.js';
import { buildManagedBaselineEnvelope } from './generation-managed-baseline-envelope.js';
import { readGenerationBindingRecord } from './generation-binding-record-store.js';

const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
function requireFact(ok,code){if(!ok)throw Object.assign(new Error('managed generation record observation mismatch'),{code});}

export async function observeManagedGenerationRecord({dataDir,instanceId,nonce}={}){
  const opts={dataDir,instanceId,nonce};
  const disk=readGenerationBindingRecord(opts);
  if(disk.status==='not_found')return Object.freeze({status:'not_found',authorization:false});
  const {record}=disk;
  const {plan,roles}=record.envelope;
  const root=where=>path.join(dataDir,roles[where].relativePath);
  const lookJournal=async()=>{
    const phase=await readGenerationPhases({journalParent:path.join(dataDir,'generation-journal'),instanceId,nonce});
    requireFact(phase.latestPhase==='prepared'&&phase.initialDurability===false&&phase.intentSha256===record.intentSha256
      &&['instanceId','nonce','oldGenerationId','newGenerationId','oldReceiptId','newReceiptId'].every(k=>phase.intent[k]===plan[k]),'BINDING_OBSERVER_INTENT_MISMATCH');
  };
  const dbFile=path.join(dataDir,'data','mc001.sqlite');
  const st=fs.lstatSync(dbFile);
  requireFact(st.isFile()&&st.nlink===1&&fs.realpathSync(dbFile)===dbFile,'BINDING_OBSERVER_DB_UNSAFE');
  const db=new DatabaseSync(dbFile,{readOnly:true});
  const dbFacts=()=>{
    const row=db.prepare(`SELECT i.root_dir,i.state,i.deleted_at_ms,i.core,i.mc_version,
      m.state AS migration_state,m.from_core,m.from_mc_version,m.to_core,m.to_mc_version,
      t.phase,t.operation_id,t.commit_nonce,t.target_core,t.target_version,t.old_receipt_id,t.new_receipt_id,t.artifact_sha256,t.candidate_jar_sha256,t.artifact_size,
      r.id AS active_id,r.artifact_sha256 AS old_sha,r.artifact_size AS old_size,
      p.id AS proposed_id,p.instance_id AS proposed_instance,p.migration_id AS proposed_migration,p.status AS proposed_status,p.artifact_sha256 AS proposed_sha,p.artifact_size AS proposed_size,p.superseded_at_ms AS proposed_superseded,
      EXISTS(SELECT 1 FROM instance_process WHERE instance_id=i.id) AS process_present,
      EXISTS(SELECT 1 FROM instance_migration x LEFT JOIN instance_migration_txn xt ON xt.migration_id=x.id WHERE x.instance_id=i.id AND x.id<>m.id AND (x.state<>'rolled_back' OR (xt.phase IS NOT NULL AND xt.phase<>'rolled_back'))) AS other_migration
      FROM instance i JOIN instance_migration m ON m.instance_id=i.id AND m.id=? JOIN instance_migration_txn t ON t.migration_id=m.id
      JOIN instance_core_receipt r ON r.instance_id=i.id AND r.status='active' LEFT JOIN instance_core_receipt p ON p.id=t.new_receipt_id WHERE i.id=?`).get(record.migrationId,instanceId);
    requireFact(row?.root_dir===root('old')&&row.state==='stopped'&&row.deleted_at_ms===null&&row.process_present===0&&row.other_migration===0
      &&row.migration_state==='prepared'&&row.phase==='trial_attested'&&row.operation_id===plan.lock.operationId&&row.commit_nonce===null
      &&row.core===row.from_core&&row.mc_version===row.from_mc_version&&row.target_core===row.to_core&&row.target_version===row.to_mc_version
      &&row.old_receipt_id===plan.oldReceiptId&&row.active_id===plan.oldReceiptId&&row.old_sha===plan.oldArtifactSha256&&row.old_size===plan.oldArtifactSize
      &&row.new_receipt_id===plan.newReceiptId&&row.artifact_sha256===plan.newArtifactSha256&&row.candidate_jar_sha256===plan.newArtifactSha256&&row.artifact_size===plan.newArtifactSize
      &&(!row.proposed_id||(row.proposed_instance===instanceId&&row.proposed_migration===record.migrationId&&['revoked','superseded'].includes(row.proposed_status)
        &&row.proposed_sha===plan.newArtifactSha256&&row.proposed_size===plan.newArtifactSize&&row.proposed_superseded!==null)), 'BINDING_OBSERVER_DB_MISMATCH');
    return row;
  };
  try {
    await lookJournal(); const before=dbFacts();
    const pair=await collectGenerationPairBaseline({oldRoot:root('old'),stagingRoot:root('candidate')});
    for(const [tree,hash,size] of [[pair.old,plan.oldArtifactSha256,plan.oldArtifactSize],[pair.staging,plan.newArtifactSha256,plan.newArtifactSize]]){
      requireFact(tree.entries.some(e=>e.rel==='server/server.jar'&&e.type==='file'&&e.sha256===hash&&e.size===size),'BINDING_OBSERVER_ARTIFACT_MISMATCH');
    }
    const rebuilt=buildManagedBaselineEnvelope({plan,managedRoot:dataDir,oldBaseline:pair.old,candidateBaseline:pair.staging});
    requireFact(rebuilt.payloadDigest===record.envelope.payloadDigest,'BINDING_OBSERVER_TREE_MISMATCH');
    try { fs.lstatSync(root('retained')); requireFact(false,'BINDING_OBSERVER_RETAINED_PRESENT'); }
    catch(e) { if(e.code!=='ENOENT')throw e; }
    await lookJournal(); requireFact(same(before,dbFacts()),'BINDING_OBSERVER_DB_DRIFT');
    const end=readGenerationBindingRecord(opts);
    const dbEnd=fs.lstatSync(dbFile);
    requireFact(end.recordSha256===disk.recordSha256&&dbEnd.ino===st.ino&&dbEnd.dev===st.dev&&fs.realpathSync(dbFile)===dbFile,'BINDING_OBSERVER_IDENTITY_DRIFT');
    return Object.freeze({status:'binding_record_observed_matching',recordSha256:disk.recordSha256,leaseHeld:false,
      noWrites:true,snapshotOnly:true,powerLossDurabilityProven:false,authorization:false,publicationAuthorized:false,startAuthorized:false,automaticRecovery:false});
  }finally{db.close();}
}
