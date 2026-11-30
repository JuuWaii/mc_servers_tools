// Private read-only composition. The SQL description is not executable or an
// authorization; both forward observations require the live forward lease.
import {readGenerationBindingRecord} from './generation-binding-record-store.js';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {observeForwardInstalled,assertObservedForwardInstalled,revalidateObservedForwardInstalled} from './generation-forward-installed-observer.js';
import {planManagedForwardPublicationDb} from './generation-managed-forward-publication-db.js';
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const PROOFS=new WeakMap();
function readJava(file,instanceId,bindingId){
  const db=new DatabaseSync(file,{readOnly:true});
  try{
    const row=db.prepare(`SELECT b.id AS bindingId,b.runtime_id AS runtimeId,r.major,r.version_text AS version,r.vendor,r.arch,r.real_path AS executable,r.kind AS runtimeKind,r.sha256 AS runtimeSha,b.checksum
      FROM instance i JOIN instance_java_binding b ON b.id=i.java_binding_id AND b.instance_id=i.id AND b.retired_at_ms IS NULL
      JOIN runtime_java r ON r.id=b.runtime_id AND r.state='active'
      WHERE i.id=? AND b.id=? AND b.activated_at_ms IS NOT NULL AND r.verified_at_ms>0 AND r.kind IN ('managed','user')
        AND b.resolved_abs_path=r.real_path AND b.resolved_vendor=r.vendor AND b.resolved_version=r.version_text AND b.resolved_arch=r.arch
        AND b.checksum IS r.sha256`).get(instanceId,bindingId);
    if(!row||row.major!==21||row.arch!=='arm64'||!path.isAbsolute(row.executable)||fs.realpathSync(row.executable)!==row.executable)fail('JAVA_PREFLIGHT_UNVERIFIED');
    const {runtimeKind,runtimeSha,checksum,...facts}=row;
    if ((runtimeKind==='managed'||runtimeSha!==null)&&!/^[a-f0-9]{64}$/.test(checksum??''))fail('JAVA_PREFLIGHT_UNVERIFIED');
    return facts;
  }finally{db.close();}
}
function identity(st){return [st.dev,st.ino,st.size,st.mode,st.nlink,st.mtimeMs,st.ctimeMs];}
function scanJava(executable){
  const fd=fs.openSync(executable,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try{
    const st=fs.fstatSync(fd);
    if(!st.isFile()||!(st.mode&0o111)||st.size<8||st.size>32*1024*1024)fail('JAVA_PREFLIGHT_UNVERIFIED');
    const bytes=Buffer.alloc(st.size);let n=0;while(n<bytes.length){const m=fs.readSync(fd,bytes,n,bytes.length-n,n);if(!m)fail('JAVA_PREFLIGHT_UNVERIFIED');n+=m;}
    if(!same(identity(st),identity(fs.fstatSync(fd)))||!same(identity(st),identity(fs.lstatSync(executable)))||fs.realpathSync(executable)!==executable)fail('JAVA_PREFLIGHT_UNVERIFIED');
    if(bytes.readUInt32LE(0)!==0xfeedfacf||bytes.readUInt32LE(4)!==0x0100000c)fail('JAVA_PREFLIGHT_UNVERIFIED'); // thin arm64 Mach-O only
    return {identity:identity(st),digest:createHash('sha256').update(bytes).digest('hex')};
  }finally{fs.closeSync(fd);}
}
function fail(code){throw Object.assign(new Error('forward preflight facts changed'),{code});}
export async function preflightManagedForwardPublication({dataDir,instanceId,nonce,locks,lockToken,lock,authority,expectedPhaseTailSha256,expectedJavaBindingId=null}={}){
  const args={dataDir,instanceId,nonce,locks,lockToken,lock,authority,expectedPhaseTailSha256};
  const binding=readGenerationBindingRecord({dataDir,instanceId,nonce});
  if(binding.status!=='binding_record_read')fail('MANAGED_FORWARD_PREFLIGHT_BINDING_MISSING');
  const take=async()=>{const out=await observeForwardInstalled(args);return {proof:out.proof,facts:assertObservedForwardInstalled(out.proof)};};
  const {facts:before}=await take();
  if(before.bindingSha256!==binding.recordSha256)fail('MANAGED_FORWARD_PREFLIGHT_BINDING_DRIFT');
  const next=()=>planManagedForwardPublicationDb({dataDir,binding:binding.record,expectedJavaBindingId,
    observed:{active:before.active,retained:before.retained,candidate:null}});
  const plan=await next();const {facts:after,proof:installedProof}=await take();
  if(!same(before,after)||!same(plan,await next())||plan.journal.phaseTailSha256!==expectedPhaseTailSha256)fail('MANAGED_FORWARD_PREFLIGHT_DRIFT');
  let proof;
  if(expectedJavaBindingId!==null){
    const database=path.join(dataDir,'data','mc001.sqlite');
    const {executable,...java}=readJava(database,instanceId,expectedJavaBindingId);
    // Runtime installer sha256 refers to the downloaded archive, not the
    // executable. Capture a separate byte digest here; compare it on commit.
    const javaBytes=scanJava(executable);
    revalidateObservedForwardInstalled(installedProof,{phaseTailSha256:expectedPhaseTailSha256},{locks,lockToken});
    proof=Object.freeze({});
    PROOFS.set(proof,{database,facts:Object.freeze({status:'managed_forward_preflight_verified',verified:true,nominalProof:true,
      dataDir,instanceId,nonce,migrationId:after.migrationId,bindingSha256:binding.recordSha256,phaseTailSha256:after.phaseTailSha256,
      terminalOperationId:after.terminalOperationId,lockPurpose:after.lockPurpose,plan,active:after.active,retained:after.retained,java:Object.freeze(java)}),
      installedProof,executable,javaBytes});
  }
  return Object.freeze({status:'managed_forward_preflight_observed',plan,bindingSha256:binding.recordSha256,
    phaseTailSha256:after.phaseTailSha256,snapshotOnly:true,noWrites:true,authorization:false,publicationAuthorized:false,startAuthorized:false,...(proof?{proof}:{})});
}

export function assertVerifiedManagedForwardPreflight(proof,lease){
  const record=PROOFS.get(proof);
  if(!record)fail('MANAGED_FORWARD_PREFLIGHT_PROOF_REQUIRED');
  if(!lease?.locks||typeof lease.lockToken!=='string'||!lease.lockToken)fail('MANAGED_FORWARD_PREFLIGHT_LEASE_REQUIRED');
  revalidateObservedForwardInstalled(record.installedProof,{phaseTailSha256:record.facts.phaseTailSha256},lease);
  const {executable,...java}=readJava(record.database,record.facts.instanceId,record.facts.java.bindingId);
  if(executable!==record.executable||!same(java,record.facts.java)||!same(scanJava(record.executable),record.javaBytes))fail('JAVA_PREFLIGHT_EXECUTABLE_CHANGED');
  return record.facts;
}

// Only a live revalidation may export the original preflight digest to the
// fixed writer. The underlying path is intentionally kept private.
export function readVerifiedForwardJavaExecutableSha256(proof,lease){
  assertVerifiedManagedForwardPreflight(proof,lease);
  return PROOFS.get(proof).javaBytes.digest;
}
