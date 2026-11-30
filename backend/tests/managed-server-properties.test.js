import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseJavaProperties, parseJavaPropertiesDetailed } from '../runtime/config-service.js';
import { managedServerProperties } from '../runtime/managed-server-properties.js';

test('managed new properties use a single loopback port and safe defaults', () => {
  const map = parseJavaProperties(managedServerProperties(50101));
  assert.equal(map.get('server-ip'), '127.0.0.1');
  assert.equal(map.get('server-port'), '50101');
  assert.equal(map.get('online-mode'), 'true');
  assert.equal(map.get('enable-query'), 'false');
  assert.equal(map.get('enable-rcon'), 'false');
  assert.equal(map.get('enable-jmx-monitoring'), 'false');
  assert.equal(map.get('level-name'), 'world');
  assert.equal(map.get('world-container'), '.');
});

test('managed imported properties preserve gameplay and replace logical network overrides', () => {
  const incoming = [
    '# imported overrides',
    'server-ip=0.0.0.0',
    'server\\u002dip:192.0.2.1',
    'server-\\',
    '  port=25565',
    'online-mode=false',
    'enable-rcon=true',
    'enable-query=true',
    'enable-jmx-monitoring=true',
    'level-name=demo-world',
    'difficulty=hard',
    'motd=hello \\',
    '  world',
  ].join('\n');
  const text = managedServerProperties(51515, incoming);
  const normalized = parseJavaProperties(text);
  assert.equal(normalized.get('server-port'), '51515');
  assert.equal(normalized.get('server-ip'), '127.0.0.1');
  assert.equal(normalized.get('online-mode'), 'true');
  assert.equal(normalized.get('enable-rcon'), 'false');
  assert.equal(normalized.get('enable-query'), 'false');
  assert.equal(normalized.get('enable-jmx-monitoring'), 'false');
  assert.equal(normalized.get('level-name'), 'demo-world');
  assert.equal(normalized.get('difficulty'), 'hard');
  assert.equal(normalized.get('motd'), 'hello world');
  assert.equal(parseJavaPropertiesDetailed(text).blocks.filter(b => b.keyCanon === 'server-ip').length, 1);
});
