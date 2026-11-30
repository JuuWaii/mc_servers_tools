// Authorized, sandboxed real candidate rehearsal. The DB is a new test DB.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { withCandidateState } from './round46-paper-migration-state.mjs';
import { observePaperTrial, validateTrialInvocation } from './round46-paper-trial-observer.mjs';
import { copyVerifiedStoppedWorld } from '../storage/acceptance/copy-verified-stopped-world.mjs';
import { runBackupPlan } from './round47-paper-backup-plan.mjs';
import { createHash } from 'node:crypto';

const args=process.argv.slice(2);
const keepBackupPlan = args.length===4 && args.pop()==='--backup-plan-only';
const {base,lineageRoot,lineageFile,worldTreeSha}=validateTrialInvocation(args);
const expectedLineageSha256='05633108062debd67201c4330fe6d182d34d93096955249bb66ccab06a1905e8';
const copy=(candidateRoot)=>copyVerifiedStoppedWorld({lineagePath:lineageFile,sourceWorldPath:path.join(lineageRoot,'world'),candidateRoot,expectedLineageSha256});
try {
  const report=await withCandidateState(base,async state=>{
    const worldCopyProof=await copy(path.join(state.candidateRoot,'world'));
    assert.equal(worldCopyProof.destinationTreeSha256,worldTreeSha);assert.equal(worldCopyProof.fileCount,17);
    let backupPlan;
    const inspectOldArtifact=()=>{
      state.assertOldInstanceUnchanged();
      const receipt=state.receipts.getActive(state.instanceId);
      assert.equal(receipt.id,state.oldReceiptId);
      const jar=path.join(state.oldInstanceRoot,'server/server.jar');
      assert.equal(fs.realpathSync(jar),jar);
      const st=fs.lstatSync(jar);assert.ok(st.isFile()&&st.nlink===1);assert.equal(st.size,receipt.artifactSize);
      const oldJarSha256=createHash('sha256').update(fs.readFileSync(jar)).digest('hex');assert.equal(oldJarSha256,receipt.artifactSha256);
      return {oldReceiptId:receipt.id,oldJarSha256,oldJarSize:st.size};
    };
    const trial=await observePaperTrial({base,candidateRoot:state.candidateRoot,migrationId:state.migrationId,
      instanceId:state.instanceId,operationId:state.txnOperationId,runtimeSnapshot:state.runtimeSnapshot,worldCopyProof,
      proveSourceAfter:async()=>{const after=await copy(path.join(base,'post-trial-source-verification'));return after.destinationTreeSha256===worldTreeSha&&after.sourceUnchanged&&after.sourceReadOnly;},
      inspectOldArtifact:keepBackupPlan?inspectOldArtifact:undefined,
      attachEvidence:async evidence=>{
        state.assertOldInstanceUnchanged();
        if(!keepBackupPlan)return state.attest(evidence);
        backupPlan=await runBackupPlan(state,evidence);
        return backupPlan.attestation;
      }});
    state.assertOldInstanceUnchanged();
    if(keepBackupPlan)assert.equal(backupPlan.status,'backup_plan_ready');
    return {...trial,...(backupPlan?{backupPlan}:{}),oldInstanceUnchanged:true,oldInstanceTreeSha256:state.oldInstanceTreeHash,oldActiveReceiptId:state.oldReceiptId};
  });
  assert.equal(report.attestation.status,'trial_attested');
  fs.writeFileSync(path.join(base,'attested.json'),JSON.stringify(report,null,2)+'\n',{flag:'wx',mode:0o600});
  console.log(JSON.stringify({attested:true,pid:report.exit.pid,report:path.join(base,'attested.json')}));
} catch(error) {
  console.error(String(error.stack??error).replaceAll(base,'<owned-root>'));process.exitCode=1;
}
