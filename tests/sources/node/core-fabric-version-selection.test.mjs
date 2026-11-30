import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {handle} from '../../../backend/sources/routes.mjs';
import {PROVIDERS} from '../../../backend/sources/index.mjs';

const instance={id:'fabric-test',state:'stopped',mcVersion:'1.21.4',
  core:{type:'fabric',loader:'fabric-loader',loaderVersion:'0.16.10'},isolation:{rootDir:'/unused-fabric-fixture'}};

test('Fabric plan and install preserve imported loader and pass installer selection; explicit overrides win',async(t)=>{
  let installWork;
  const calls=[];
  const original=PROVIDERS.fabric;
  t.after(()=>{PROVIDERS.fabric=original;});
  PROVIDERS.fabric=async(opts)=>{
    calls.push(opts);
    if(installWork) throw Object.assign(new Error('Stop before download'),{code:'TEST_STOP_BEFORE_DOWNLOAD'});
    return {gameVersion:opts.gameVersion,javaMajor:21,loader:{kind:'fabric-loader',version:opts.loaderVersion},artifact:{upstream:{installerVersion:opts.installerVersion}}};
  };
  const services={instanceService:{getOrThrow:()=>instance},instanceLocks:{inspect:()=>null,acquire(){},withLock(){}},
    operations:{create:()=>({id:'op'}),start(_op,run){installWork=()=>run({progress(){}});},view:x=>x}};
  async function route(tail,body){
    const req=Readable.from([Buffer.from(JSON.stringify({source:'fabric',...body}))]);req.method='POST';
    let status,output;const res={writeHead(n){status=n;},end(b){output=JSON.parse(b);}};
    assert.equal(await handle({req,res,session:{scopes:['operate']},parts:['api','v1','instances',instance.id,'core',...tail],services,config:{}}),true);
    return {status,output};
  }
  let r=await route(['plan'],{installerVersion:'1.0.1'});
  assert.equal(r.status,200);
  assert.equal(r.output.plan.loader.version,'0.16.10');
  assert.equal(r.output.plan.artifact.upstream.installerVersion,'1.0.1');
  r=await route(['plan'],{loaderVersion:'0.20.1'});
  assert.equal(r.output.plan.loader.version,'0.20.1');
  assert.equal(r.output.plan.artifact.upstream.installerVersion,'latest');
  r=await route(['plan'],{gameVersion:'1.21.5'});
  assert.equal(r.output.plan.loader.version,'latest','do not inherit loader for a different target game');
  r=await route([],{installerVersion:'1.0.1'});
  assert.equal(r.status,202);
  await assert.rejects(installWork(),{code:'TEST_STOP_BEFORE_DOWNLOAD'});
  assert.equal(calls.at(-1).loaderVersion,'0.16.10');
  assert.equal(calls.at(-1).installerVersion,'1.0.1');
});
