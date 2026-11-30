// Private, non-authorizing bridge. No paths supplied by a remote caller; no
// persistent record, rename, receipt activation, start, or recovery is performed.
import path from 'node:path';
import { resolveGenerationManagedLayout } from './generation-managed-layout.js';
import { resolveManagedGenerationDbBinding } from './generation-managed-db-binding.js';
import { collectGenerationPairBaseline, recheckGenerationPairBaseline } from './generation-tree-baseline.js';
import { buildManagedBaselineEnvelope } from './generation-managed-baseline-envelope.js';

function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function same(a,b) { return JSON.stringify(a)===JSON.stringify(b); }
function matchArtifact(tree, receipt) {
  const slot=tree.entries.find(e=>e.rel==='server/server.jar');
  if (slot?.type!=='file'||slot.sha256!==receipt.artifactSha256||slot.size!==receipt.artifactSize) {
    fail('MANAGED_PRECOMMIT_ARTIFACT_MISMATCH','受管树的核心工件与收据不一致');
  }
}

export async function captureManagedGenerationPrecommit({db,dataDir,instanceId,nonce,migrationId,authority,locks,lockToken,lock}={}) {
  const common={db,instanceId,nonce,locks,lockToken,lock};
  const getLayout=()=>resolveGenerationManagedLayout({...common,dataDir});
  const getFacts=()=>resolveManagedGenerationDbBinding({...common,journalParent:path.join(dataDir,'generation-journal'),migrationId,authority});
  const layout=getLayout();
  if(!layout.candidatePathPresent)fail('MANAGED_PRECOMMIT_CANDIDATE_MISSING','尚无受管候选树');
  const before=await getFacts();
  if(before.journal.latestPhase!=='prepared'||before.db.txnPhase!=='trial_attested'||before.db.commitNonce!==null) {
    fail('MANAGED_PRECOMMIT_PHASE_INVALID','只在准备阶段截取尚未发布的试运行收据');
  }
  const {instanceRoot:oldRoot,candidateRoot:stagingRoot,retainedOldRoot}=layout.roots;
  const baseline=await collectGenerationPairBaseline({oldRoot,stagingRoot});
  matchArtifact(baseline.old,before.db.oldReceipt);
  matchArtifact(baseline.staging,before.db.newReceipt);
  await recheckGenerationPairBaseline({oldRoot,stagingRoot,baseline});
  const after=await getFacts();
  if(!same(before,after)||!same(layout,getLayout())) {
    fail('MANAGED_PRECOMMIT_FACTS_CHANGED','租约下的整树或数据库事实已变更');
  }
  const plan={instanceId,nonce,oldGenerationId:before.journal.oldGenerationId,newGenerationId:before.journal.newGenerationId,
    oldReceiptId:before.db.oldReceipt.id,oldArtifactSha256:before.db.oldReceipt.artifactSha256,oldArtifactSize:before.db.oldReceipt.artifactSize,
    newReceiptId:before.db.newReceipt.id,newArtifactSha256:before.db.newReceipt.artifactSha256,newArtifactSize:before.db.newReceipt.artifactSize,lock:before.lock};
  const envelope=buildManagedBaselineEnvelope({plan,managedRoot:dataDir,oldBaseline:baseline.old,candidateBaseline:baseline.staging});
  if(path.join(dataDir,envelope.roles.retained.relativePath)!==retainedOldRoot) {
    fail('MANAGED_PRECOMMIT_LAYOUT_MISMATCH','保留目录的受管相对路径不一致');
  }
  return Object.freeze({schemaVersion:1,status:'managed_precommit_sampled',envelope,migrationId,intentSha256:before.journal.intentSha256,
    snapshotOnly:true,noWrites:true,durableBinding:false,authorization:false,publicationAuthorized:false,startAuthorized:false,automaticRecovery:false});
}
