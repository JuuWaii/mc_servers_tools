import {test} from 'node:test';
import assert from 'node:assert/strict';
import {buildMigrationTrialProperties,classifyMigrationTrialStdout} from '../runtime/migration-service.js';

test('candidate scratch properties isolate the cooperating server from live configuration',()=>{
  const props=new Map(buildMigrationTrialProperties(40033).trim().split('\n').map(line=>line.split('=')));
  assert.equal(props.get('server-ip'),'127.0.0.1');assert.equal(props.get('server-port'),'40033');
  for(const key of ['enable-rcon','enable-query','enable-jmx-monitoring','enable-command-block'])assert.equal(props.get(key),'false');
  assert.equal(props.has('rcon.password'),false);assert.throws(()=>buildMigrationTrialProperties(25565));
});

test('classify only a complete stdout Ready line; plain fixture Ready is never mc-ready',()=>{
  assert.equal(classifyMigrationTrialStdout('[12:17:03 INFO]: Done (9.321s)! For help, type "help"\n'),'mc-ready');
  assert.equal(classifyMigrationTrialStdout('[Server thread/INFO]: Done (1.1s)! For help, type "help"\r\n'),'mc-ready');
  assert.equal(classifyMigrationTrialStdout('[12:17:03 INFO]: Done (9.321s)! For help, type "help"'),null);
  assert.equal(classifyMigrationTrialStdout('wrong context Done (1.0s)!\n'),null);
  assert.equal(classifyMigrationTrialStdout('READY\n'),'process-ready');
});
