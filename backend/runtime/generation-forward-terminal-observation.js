// Independent cold snapshot of a completed forward switch. No live lease, no
// mutation, and no startup authorization. The atomic evidence must match the
// journal predecessor; a successful read does not prove physical durability.
import {verifyManagedForwardTerminalDb} from './generation-forward-terminal-db.js';
import {observeColdForwardPostcommit} from './generation-forward-postcommit-cold-observer.js';
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const output=(status,reasonCode)=>Object.freeze({schemaVersion:1,status,reasonCode,
  matched:status==='forward_terminal_snapshot_matched',snapshotOnly:true,noWrites:true,
  priorJavaLauncherBytesMatched:status==='forward_terminal_snapshot_matched',powerLossDurabilityProven:false,
  authorization:false,publicationAuthorized:false,startAuthorized:false,recoveryAuthorized:false});
export async function observeManagedForwardTerminal({dataDir,instanceId,nonce,expectedPhaseTailSha256,java}={}) {
  if(typeof expectedPhaseTailSha256!=='string'||!/^[a-f0-9]{64}$/.test(expectedPhaseTailSha256))return output('forward_terminal_unproven','FORWARD_TERMINAL_EXPECTED_TAIL_REQUIRED');
  try {
    const keys={dataDir,instanceId,nonce,expectedPhaseTailSha256};
    const getSql=()=>verifyManagedForwardTerminalDb({...keys,java});
    const first=await getSql();
    if(first.journal.latestPhase==='new_installed')return output('forward_commit_phase_lag_hold','DB_COMMITTED_JOURNAL_LAG');
    if(!first.terminal||first.forwardEvidence?.status!=='matched')return output('forward_terminal_unproven','FORWARD_SQL_STATE_UNPROVEN');
    if(!first.java.executableHashVerified||first.java.executableDigest!==first.forwardEvidence.java.executableSha256)return output('forward_terminal_unproven','FORWARD_JAVA_LAUNCHER_UNPROVEN');
    const tree=await observeColdForwardPostcommit(keys);
    if(!tree.matched||tree.postcommit!==true||tree.bindingSha256!==first.bindingSha256||tree.intentSha256!==first.journal.intentSha256||tree.phaseTailSha256!==first.journal.phaseTailSha256||tree.active?.contentDigest!==first.forwardEvidence.observedContentDigest) {
      return output('forward_terminal_unproven','FORWARD_TREE_STATE_UNPROVEN');
    }
    const last=await getSql();
    if(!same(first,last))return output('forward_terminal_unproven','FORWARD_SQL_STATE_DRIFT');
    return output('forward_terminal_snapshot_matched',null);
  }catch {return output('forward_terminal_unproven','FORWARD_TERMINAL_UNAVAILABLE');}
}
