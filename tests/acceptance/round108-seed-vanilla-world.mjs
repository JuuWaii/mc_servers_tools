// Generates a real saved Vanilla 1.21.3 world only inside the test's disposable
// instance. The caller pins the official JAR bytes before invoking.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {isPortAvailable} from '../../backend/runtime/isolation.js';
import {buildJavaEnv} from '../../backend/runtime/java.js';
import {buildMigrationTrialProperties,classifyMigrationTrialStdout} from '../../backend/runtime/migration-service.js';

export async function seedVanillaWorld(root,java,port){
  assert.ok(Number.isInteger(port)&&port>=30000&&port<40000&&await isPortAvailable(port),'no isolated source port');
  assert.equal(fs.realpathSync(root),root);
  assert.ok(!fs.existsSync(path.join(root,'world')));
  const jar=path.join(root,'server/server.jar');assert.equal(fs.realpathSync(jar),jar);

  fs.writeFileSync(path.join(root,'eula.txt'),'eula=true\n',{flag:'wx',mode:0o600});
  fs.writeFileSync(path.join(root,'server.properties'),buildMigrationTrialProperties(40099).replace('server-port=40099',`server-port=${port}`),{flag:'wx',mode:0o600});
  const child=spawn(java,['-Xms256M','-Xmx1G','-jar',jar,'nogui'],{cwd:root,env:buildJavaEnv(process.env,{instanceRoot:root}),stdio:['pipe','pipe','pipe']});
  child.stdin.on('error',()=>{});child.stderr.resume();
  let settled=false;let timer;let window='';
  const closed=new Promise((resolve,reject)=>{child.once('close',(code,signal)=>resolve({code,signal}));child.once('error',reject);});
  try{
    const ready=new Promise(resolve=>{child.stdout.on('data',chunk=>{
      window=(window+chunk.toString('utf8')).slice(-8192);
      const vanillaReady=/^\[(?:\d\d:\d\d:\d\d)\] \[Server thread\/INFO\]: Done \([0-9.]+s\)! For help, type "help"\r?$/m.test(window);
      if(!settled&&(vanillaReady||classifyMigrationTrialStdout(window)==='mc-ready')){settled=true;resolve(true);}
    });});
    const started=await Promise.race([ready,closed.then(()=>false),new Promise(resolve=>{timer=setTimeout(()=>resolve(false),65000);})]);
    clearTimeout(timer);assert.equal(started,true,'Vanilla did not reach mc-ready: '+window.split('\n').map(x=>x.replaceAll(root,'<test-root>')).slice(-12).join('\n'));
    child.stdin.write('stop\n');
    const out=await Promise.race([closed,new Promise(resolve=>{timer=setTimeout(()=>resolve(null),18000);})]);
    clearTimeout(timer);assert.deepEqual(out,{code:0,signal:null});
    assert.equal(await isPortAvailable(port),true);
  }finally{
    clearTimeout(timer);
    if(child.exitCode===null&&child.signalCode===null){child.kill('SIGTERM');await closed.catch(()=>{});}
  }
}
