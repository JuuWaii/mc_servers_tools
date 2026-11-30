// Test-only loopback start of a byte-verified copy. Never calls or alters the
// product start gate. Minecraft Status protocol is not player login.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import {spawn,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {buildJavaEnv} from '../../backend/runtime/java.js';
import {isPortAvailable} from '../../backend/runtime/isolation.js';
import {classifyMigrationTrialStdout} from '../../backend/runtime/migration-service.js';

const vi=n=>{const a=[];do{a.push((n&127)|(n>127?128:0));n>>>=7;}while(n);return Buffer.from(a);};
const frame=b=>Buffer.concat([vi(b.length),b]);
function readVi(b,start=0){let n=0;for(let i=0;i<5;i++){if(start+i>=b.length)return null;const x=b[start+i];n+=(x&127)*2**(7*i);if(!(x&128))return [n,start+i+1];}throw new Error('Minecraft VarInt too long');}
function queryLocalMinecraftStatus(port,protocol,label){
  assert.ok(Number.isInteger(port)&&port>=30000&&port<40000);
  return new Promise((resolve,reject)=>{
    let bytes=Buffer.alloc(0),done=false;
    const socket=net.createConnection({host:'127.0.0.1',port});
    const finish=(error,value)=>{if(done)return;done=true;socket.destroy();if(error)reject(error);else resolve(value);};
    socket.setTimeout(3000,()=>finish(new Error('Minecraft status timed out')));
    socket.on('error',finish);socket.on('end',()=>finish(new Error('Minecraft status response was incomplete')));
    socket.once('connect',()=>{
      const host=Buffer.from('127.0.0.1'),p=Buffer.alloc(2);p.writeUInt16BE(port);
      socket.write(Buffer.concat([frame(Buffer.concat([vi(0),vi(protocol),vi(host.length),host,p,vi(1)])),frame(vi(0))]));
    });
    socket.on('data',chunk=>{try{
      if(bytes.length+chunk.length>65540)throw new Error('Minecraft status response exceeded bound');
      bytes=Buffer.concat([bytes,chunk]);const size=readVi(bytes);if(!size)return;
      if(size[0]>65535)throw new Error('Minecraft status frame exceeded bound');
      if(bytes.length<size[0]+size[1])return;
      const packet=bytes.subarray(size[1],size[0]+size[1]);const type=readVi(packet),len=type&&readVi(packet,type[1]);
      if(!len||type[0]!==0||len[0]+len[1]!==packet.length)throw new Error('Minecraft status packet malformed');
      const json=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(packet.subarray(len[1])));
      const expectedVersion=label==='B'?'1.20.4':'Purpur 1.21.4';
      const name=json.version?.name,online=json.players?.online,observedProtocol=json.version?.protocol;
      const versionMatches=typeof name==='string'&&(label==='B'?name===expectedVersion:/purpur/i.test(name)&&/1\.21\.4/.test(name));
      if(observedProtocol!==protocol||!versionMatches||online!==0){
        const observed={protocol:typeof observedProtocol==='number'?observedProtocol:typeof observedProtocol,
          version:typeof name==='string'?name.slice(0,64):typeof name,onlineType:typeof online};
        throw new Error(`Minecraft status identity mismatch ${label}: expected protocol=${protocol}, version=${expectedVersion}, online=0 (number); observed ${JSON.stringify(observed)}`);
      }
      finish(null,{protocol:json.version.protocol,version:json.version.name});
    }catch(error){finish(error);}});
  });
}

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
function assertListenerOwned(pid,port){
  const check=spawnSync('/usr/sbin/lsof',['-nP','-a','-p',String(pid),`-iTCP:${port}`,'-sTCP:LISTEN','-Fn'],{encoding:'utf8',timeout:4000});
  assert.equal(check.status,0,'owned child listener was not observed');
  assert.ok(check.stdout.split('\n').includes(`n127.0.0.1:${port}`),'owned listener is not bound to IPv4 loopback');
}

export async function startPublishedCopy({root,java,port,jarSha,javaSha,configSha,duringReady=null,peerVanilla=false}){
  assert.equal(fs.realpathSync(root),root);assert.match(path.basename(path.dirname(root)),/^mc001-r94-physical-/);
  assert.equal(path.basename(root),peerVanilla?'r114-peer-vanilla-copy':'r113-first-start-copy');
  assert.equal(sha(fs.readFileSync(java)),javaSha);
  const jar=path.join(root,'server/server.jar');assert.equal(sha(fs.readFileSync(jar)),jarSha);
  const properties=fs.readFileSync(path.join(root,'server.properties'));assert.equal(sha(properties),configSha);
  assert.match(properties.toString(),/^server-ip=127\.0\.0\.1$/m);assert.match(properties.toString(),new RegExp(`^server-port=${port}$`,'m'));
  assert.equal(fs.readFileSync(path.join(root,'eula.txt'),'utf8').trim(),'eula=true');
  assert.equal(await isPortAvailable(port),true);
  const child=spawn(java,['-Xms256M','-Xmx1G','-jar',jar,'nogui'],{cwd:root,env:buildJavaEnv(process.env,{instanceRoot:root}),stdio:['pipe','pipe','pipe']});
  child.stdin.on('error',()=>{});child.stderr.resume();
  let window='';let timer;
  const closed=new Promise(resolve=>{child.once('close',(code,signal)=>resolve({code,signal}));child.once('error',error=>resolve({error:error.code}));});
  const bounded=async(p,ms)=>{try{return await Promise.race([p,new Promise(resolve=>{timer=setTimeout(()=>resolve(null),ms);})]);}finally{clearTimeout(timer);}};
  try{
    const ready=new Promise(resolve=>child.stdout.on('data',chunk=>{
      window=(window+chunk.toString('utf8')).slice(-8192);
      if(classifyMigrationTrialStdout(window)==='mc-ready'||(peerVanilla&&/^\[\d\d:\d\d:\d\d\] \[Server thread\/INFO\]: Done \([0-9.]+s\)! For help, type "help"\r?$/m.test(window)))resolve(true);
    }));
    assert.equal(await bounded(Promise.race([ready,closed.then(()=>false)]),60000),true,
      'Purpur readiness not observed: '+window.replaceAll(root,'<test-root>').split('\n').slice(-8).join('\n'));
    const protocol=peerVanilla?765:769;
    const label=peerVanilla?'B':'A';
    const probeStatus=()=>{
      assert.equal(child.exitCode,null);
      assert.equal(child.signalCode,null);
      assertListenerOwned(child.pid,port);
      return queryLocalMinecraftStatus(port,protocol,label);
    };
    const status=await probeStatus();
    const concurrent=duringReady?await duringReady(probeStatus):null;
    assert.deepEqual(await probeStatus(),status);
    child.stdin.write('stop\n');assert.deepEqual(await bounded(closed,20000),{code:0,signal:null});
    assert.equal(await isPortAvailable(port),true);
    return {label,pid:child.pid,port,gameStatusResponded:true,protocol:status.protocol,version:status.version,playerLoginTested:false,gracefulExit:true,portReleased:true,listenerPidVerified:true,concurrent};
  }finally{
    if(child.exitCode===null&&child.signalCode===null&&child.pid){
      child.kill('SIGTERM');if(!await bounded(closed,4000)){child.kill('SIGKILL');assert.ok(await bounded(closed,5000),'owned child failed to exit');}
    }
  }
}
