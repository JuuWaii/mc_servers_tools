// Test-only use of exact stopped, verified Paper 1.20.4 three-dimension fixture.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
const sha=b=>createHash('sha256').update(b).digest('hex');
const fixture=fileURLToPath(new URL('../../.local/acceptance/round78-staging-1795441000/',import.meta.url)).replace(/\/$/,'');
const reportFile=new URL('../storage/evidence/round78-r76-world-staging-1795441181454.json',import.meta.url);
const dimensions=['world','world_nether','world_the_end'];
const pinned='6a982e86f3b6b9eb1304d6550fbec9d00b9e0efedfc1c467ada3406091ff026d';
function regular(file,max){
  assert.equal(fs.realpathSync(file),file);const st=fs.lstatSync(file);
  assert.ok(st.isFile()&&st.nlink===1&&st.size<=max);
  return fs.readFileSync(file);
}
function snapshot(root){
  assert.equal(fs.realpathSync(root),root);
  const rows=[];let total=0,entries=0;
  function walk(dir,depth){
    assert.ok(depth<=20);
    for(const name of fs.readdirSync(dir)){
      assert.ok(++entries<=2048);const p=path.join(dir,name),st=fs.lstatSync(p);
      if(st.isDirectory())walk(p,depth+1);
      else {const bytes=regular(p,40*1024*1024);total+=bytes.length;assert.ok(total<=128*1024*1024);rows.push([path.relative(root,p),bytes.length,sha(bytes)]);}
    }
  }
  walk(root,0);rows.sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0);return {rows,files:rows.length,totalBytes:total,treeSha256:sha(JSON.stringify(rows))};
}
// Bounded binary NBT; reads only the int named DataVersion in the root Data
// compound, not an arbitrary substring or chunk/version from another tag.
export function readWorldDataVersion(compressed){
  const b=gunzipSync(compressed,{maxOutputLength:2*1024*1024});let at=0,budget=250000,version;
  function advance(n){assert.ok(Number.isSafeInteger(n)&&n>=0&&at+n<=b.length);const before=at;at+=n;return before;}
  const u8=()=>b.readUInt8(advance(1)),u16=()=>b.readUInt16BE(advance(2)),i32=()=>b.readInt32BE(advance(4));
  function text(){const n=u16();return b.toString('utf8',advance(n),at);}
  function payload(tag,depth,scope=0){
    assert.ok(depth<=40&&--budget>=0);
    if(tag>=1&&tag<=6){advance([0,1,2,4,8,4,8][tag]);return;}
    if(tag===7||tag===11||tag===12){const n=i32();advance(n*({7:1,11:4,12:8}[tag]));return;}
    if(tag===8){advance(u16());return;}
    if(tag===9){const type=u8(),n=i32();assert.ok(n>=0&&n<=budget&&type<=12&&(type!==0||n===0));for(let i=0;i<n;i++)payload(type,depth+1);return;}
    assert.equal(tag,10);
    let dataSeen=false;
    for(let t=u8();t!==0;t=u8()){
      const n=text();
      if(scope===1&&n==='Data') {assert.ok(!dataSeen);dataSeen=true;assert.equal(t,10);payload(t,depth+1,2);}
      else if(scope===2&&n==='DataVersion'){assert.equal(version,undefined);assert.equal(t,3);version=i32();}
      else payload(t,depth+1);
    }
  }
  assert.equal(u8(),10);text();payload(10,0,1);assert.equal(at,b.length);assert.ok(Number.isInteger(version)&&version>0);return version;
}
function checks(root){
  return Object.fromEntries(dimensions.map(name=>{const p=path.join(root,name);const out=snapshot(p);const dataVersion=readWorldDataVersion(regular(path.join(p,'level.dat'),1024*1024));return [name,{...out,dataVersion}];}));
}
export function stageRound78Worlds(target){
  assert.equal(fs.realpathSync(fixture),fixture);
  regular(path.join(fixture,'.round78-staging'),1024);
  const bytes=fs.readFileSync(reportFile);assert.equal(sha(bytes),pinned);const spec=JSON.parse(bytes);assert.equal(spec.status,'ready');
  const before=checks(fixture);
  for(const name of dimensions){
    const {rows,...info}=before[name];const expected=spec.stagedTrees[name];
    assert.equal(info.treeSha256,expected.treeSha256);assert.equal(info.totalBytes,expected.totalBytes);assert.equal(info.dataVersion,3700);
    assert.deepEqual(rows,expected.entries);
    const live=path.join(target,name);
    try {fs.mkdirSync(live,{mode:0o700});}
    catch(error){if(error.code!=='EEXIST')throw error;assert.equal(fs.realpathSync(live),live);assert.ok(fs.lstatSync(live).isDirectory());assert.deepEqual(fs.readdirSync(live),[],'only a new empty instance directory may be adopted');}
    for(const [rel,size,digest] of rows){
      assert.ok(!path.isAbsolute(rel)&&!rel.split('/').some(x=>!x||x==='.'||x==='..'));
      const out=path.join(live,rel),body=regular(path.join(fixture,name,rel),40*1024*1024);
      assert.equal(body.length,size);assert.equal(sha(body),digest);
      fs.mkdirSync(path.dirname(out),{recursive:true,mode:0o700});fs.writeFileSync(out,body,{flag:'wx',mode:0o600});
    }
  }
  assert.deepEqual(checks(target),before);
  function compact(worlds){return Object.fromEntries(Object.entries(worlds).map(([name,{rows,...info}])=>[name,info]));}
  return ()=>{
    const after=checks(target);assert.deepEqual(checks(fixture),before);
    for(const name of dimensions){assert.equal(after[name].dataVersion,4189);assert.notEqual(after[name].treeSha256,before[name].treeSha256);}
    return {sourceManifestSha256:pinned,before:compact(before),after:compact(after),sourceStagingUnchanged:true,allChunksUpgraded:false};
  };
}
