// Authorized test-only real Paper load of a copy of the verified Round75 sandbox world.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { withCandidateState } from './round46-paper-migration-state.mjs';
import { observePaperTrial, validateTrialInvocation } from './round46-paper-trial-observer.mjs';

const repo=fileURLToPath(new URL('../../',import.meta.url));
const evidence='tests/storage/evidence/round75-cross-core-world-load-plan-1795438676101.json';
const plan=JSON.parse(fs.readFileSync(path.join(repo,evidence),'utf8'));
assert.equal(plan.schema,'mc001.round75-cross-core-world-load-plan.v1');
assert.equal(plan.isolatedPack,'.local/acceptance/round75-isolated-1795436000');
assert.equal(plan.copyRoot,plan.isolatedPack+'/sandbox-world');
assert.equal(plan.peerRoot,plan.isolatedPack+'/peer');
const {base,lineageRoot,lineageFile,worldTreeSha}=validateTrialInvocation(process.argv.slice(2));
const sha=b=>createHash('sha256').update(b).digest('hex');
const marker=path.join(repo,plan.isolatedPack,'.round75-isolated-pack');
assert.equal(fs.realpathSync(marker),marker);
assert.ok(fs.lstatSync(marker).isFile()&&fs.lstatSync(marker).nlink===1);
const copyRoot=path.join(repo,plan.copyRoot),peer=path.join(repo,plan.peerRoot),source=path.join(lineageRoot,'world');
function tree(root){
  assert.equal(fs.realpathSync(root),root);assert.ok(fs.lstatSync(root).isDirectory());
  const rows=[];let count=0,total=0;
  function walk(dir,depth){
    assert.ok(depth<=24);
    for(const name of fs.readdirSync(dir)){
      assert.ok(++count<=4096);const full=path.join(dir,name);const st=fs.lstatSync(full);
      if(st.isDirectory())walk(full,depth+1);
      else {assert.ok(st.isFile()&&st.nlink===1&&st.size<=64*1024*1024);total+=st.size;assert.ok(total<=128*1024*1024);rows.push([path.relative(root,full),st.size,sha(fs.readFileSync(full))]);}
    }
  }
  walk(root,0);rows.sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0);return {sha256:sha(JSON.stringify(rows)),rows,total};
}
const frozenBefore=tree(source),copyBefore=tree(copyRoot),peerBefore=tree(peer);
assert.equal(frozenBefore.sha256,worldTreeSha);assert.deepEqual(copyBefore,frozenBefore);assert.equal(copyBefore.rows.length,17);
assert.equal(peerBefore.sha256,plan.pins.peer.treeSha256);
const proof={schema:'mc001.round76-snapshot-copy/1',sourceTreeSha256:worldTreeSha,destinationTreeSha256:worldTreeSha,fileCount:17,totalBytes:copyBefore.total,sourceUnchanged:true,sourceReadOnly:true,scope:'Seatbelt denies writes outside fresh test root; Round75 staged copy itself has writable mode bits'};
try{
  const report=await withCandidateState(base,async state=>{
    const candidateWorld=path.join(state.candidateRoot,'world');
    fs.mkdirSync(candidateWorld,{mode:0o700});
    for(const [rel,size,digest] of copyBefore.rows){
      assert.ok(!path.isAbsolute(rel)&&!rel.split('/').some(x=>!x||x==='..'||x==='.'));
      const from=path.join(copyRoot,rel),to=path.join(candidateWorld,rel);
      assert.equal(fs.realpathSync(from),from);fs.mkdirSync(path.dirname(to),{recursive:true,mode:0o700});
      fs.copyFileSync(from,to,fs.constants.COPYFILE_EXCL);fs.chmodSync(to,0o600);
      const b=fs.readFileSync(to);assert.equal(b.length,size);assert.equal(sha(b),digest);
    }
    assert.deepEqual(tree(candidateWorld),copyBefore);
    const proveSourceAfter=()=>{
      assert.deepEqual(tree(source),frozenBefore);assert.deepEqual(tree(copyRoot),copyBefore);assert.deepEqual(tree(peer),peerBefore);
      assert.equal(sha(fs.readFileSync(lineageFile)),plan.pins.source.lineageSha256);return true;
    };
    const trial=await observePaperTrial({base,candidateRoot:state.candidateRoot,migrationId:state.migrationId,instanceId:state.instanceId,operationId:state.txnOperationId,runtimeSnapshot:state.runtimeSnapshot,worldCopyProof:proof,proveSourceAfter,attachEvidence:ev=>{state.assertOldInstanceUnchanged();return state.attest(ev);}});
    state.assertOldInstanceUnchanged();
    assert.match(trial.log,/Preparing level "world"/i);
    assert.match(trial.log,/Saving (players|worlds)/i);
    const post=tree(candidateWorld);
    assert.ok(post.rows.some(([rel,size])=>rel==='level.dat'&&size>0));
    assert.notEqual(post.sha256,copyBefore.sha256,'loaded candidate should have saved new world state');
    return {...trial,sourceFrozen:worldTreeSha,sourceCopy:copyBefore.sha256,peerTree:peerBefore.sha256,sourceAndPeerUnchanged:true,candidateAfterStop:{treeSha256:post.sha256,files:post.rows.length,size:post.total},oldReceiptUnchanged:true,oldInstanceTreeSha256:state.oldInstanceTreeHash,wholeTreePromoted:false};
  });
  fs.writeFileSync(path.join(base,'round76-world-load.json'),JSON.stringify(report,null,2)+'\n',{flag:'wx',mode:0o600});
  console.log(JSON.stringify({ok:true,pid:report.exit.pid,report:path.join(base,'round76-world-load.json')}));
}catch(e){console.error(String(e.stack??e).replaceAll(base,'<owned-root>'));process.exitCode=1;}
