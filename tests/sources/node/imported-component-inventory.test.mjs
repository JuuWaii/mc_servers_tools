import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {handle} from '../../../backend/components/routes.mjs';
const sha='d'.repeat(64);
const instanceId='01a00000-0000-7000-8000-000000000001';

async function fixture(t){
  const root=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'mc-import-inventory-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const file=path.join(root,'.mc-import.json');
  async function request(scope=['read'],ids=[instanceId],tail=['imports','inventory']){
    let status,body;
    await handle({req:{method:'GET'},res:{writeHead(s){status=s;},end(b){body=JSON.parse(b);}},session:{scopes:scope,instanceIds:ids},parts:['api','v1','instances',instanceId,'components',...tail],config:{dataDir:root},services:{instanceService:{getOrThrow:()=>({isolation:{rootDir:root}})}}});
    return {status,body};
  }
  return {root,file,request};
}
const journal=(files)=>({schemaVersion:2,source:{kind:'mrpack',sha256:sha,path:'/private/pack.mrpack'},files,eula:{value:'true'}});
const mod=(p)=>({path:p,sha256:sha,size:17});

test('imported inventory is scoped manifest-only metadata, not a managed component',async(t)=>{
  const {root,file,request}=await fixture(t);
  const original=JSON.stringify(journal([mod('mods/Lithium.jar'),mod('mods/one.jar'),mod('../x.jar'),mod('eula.txt'),mod('fabric-launcher.jar')]));
  await fs.writeFile(file,original);
  const result=await request();assert.equal(result.status,200);
  assert.deepEqual(result.body.imported,{status:'manifest-only',readOnly:true,managed:false,archiveSha256:sha,entries:['mods/Lithium.jar','mods/one.jar'].map(path=>({path,sha256:sha,size:17,kind:'mod',origin:'import-manifest',managed:false}))});
  assert.equal((await request(['operate'])).status,403);
  assert.equal((await request(['read'],['b'])).status,403);
  assert.deepEqual((await request(['read'],[instanceId],[])).body,{components:[],restartRequired:false});
  assert.deepEqual(await fs.readdir(root),['.mc-import.json']);
  assert.equal(await fs.readFile(file,'utf8'),original);
});

test('missing, malformed, aliased, oversized and duplicate manifests fail closed',async(t)=>{
  const {root,file,request}=await fixture(t);
  assert.equal((await request()).body.imported.status,'absent');
  const peer=path.join(root,'peer');await fs.writeFile(peer,JSON.stringify(journal([mod('mods/file.jar')])));
  await fs.symlink(peer,file);assert.equal((await request()).body.imported.status,'unavailable');
  await fs.unlink(file);await fs.link(peer,file);assert.equal((await request()).body.imported.status,'unavailable');
  await fs.unlink(file);await fs.writeFile(file,Buffer.alloc(4*1024*1024+1));assert.equal((await request()).body.imported.status,'unavailable');
  await fs.writeFile(file,'{malformed');assert.equal((await request()).body.imported.status,'unavailable');
  await fs.writeFile(file,JSON.stringify(journal([mod('mods/file.jar'),mod('mods/FILE.jar')])));assert.equal((await request()).body.imported.status,'unavailable');
});
