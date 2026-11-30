// Private restart diagnostic: cross-check independently sampled filesystem and
// SQL evidence; never opens a startup or recovery path.
import { readGenerationBindingRecord } from './generation-binding-record-store.js';
import { readManagedRollbackMarker } from './generation-rollback-marker-store.js';
import { detectManagedRollbackTerminalDb } from './generation-rollback-terminal-db.js';
import { verifyColdRollbackTerminal } from './generation-rollback-terminal-cold-verifier.js';

export async function observeManagedRollbackTerminal({dataDir,instanceId,nonce}={}) {
  const args={dataDir,instanceId,nonce};
  const view=(matched,reasonCode)=>Object.freeze({schemaVersion:1,status:matched?'rollback_terminal_observed':'rollback_terminal_unproven',matched,reasonCode,
    snapshotOnly:true,authorization:false,startAuthorized:false,publicationAuthorized:false,recoveryAuthorized:false,noWrites:true});
  const readPair=()=>{
    const b=readGenerationBindingRecord(args),m=readManagedRollbackMarker(args);
    if(b.status!=='binding_record_read'||m.status!=='rollback_marker_read'||m.record.recordSha256!==b.recordSha256)return null;
    return {b,m};
  };
  try {
    const pre=readPair();if(!pre)return view(false,'ROLLBACK_TERMINAL_RECORD_PAIR_MISSING');
    const db1=await detectManagedRollbackTerminalDb({...args,binding:pre.b.record});
    const fs=await verifyColdRollbackTerminal(args);
    if(!fs.matched)return view(false,'ROLLBACK_TERMINAL_FILESYSTEM_UNPROVEN');
    const db2=await detectManagedRollbackTerminalDb({...args,binding:pre.b.record});
    if(db1.terminal!==true||db2.terminal!==true||JSON.stringify(db1)!==JSON.stringify(db2)||db2.journal.lastPhaseSha256!==pre.m.record.lastPhaseSha256||db2.journal.latestPhase!==pre.m.record.lastPhase)return view(false,'ROLLBACK_TERMINAL_DB_CHANGED');
    const post=readPair();
    if(post?.b.recordSha256!==pre.b.recordSha256||post?.m.markerSha256!==pre.m.markerSha256)return view(false,'ROLLBACK_TERMINAL_RECORD_PAIR_CHANGED');
    return view(true,null);
  }catch { return view(false,'ROLLBACK_TERMINAL_UNAVAILABLE'); }
}
