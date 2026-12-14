import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';
import { SessionStore } from '../../auth/sessions.js';
import { loadConfig } from '../../core/config.js';
import { openDatabase } from '../../db/database.js';
import { InstanceRepository, AuditRepository } from '../../db/repositories.js';
import { InstanceService } from '../../runtime/instance-service.js';
import { InstanceLocks } from '../../runtime/instance-locks.js';
import { createApp } from '../../server/app.js';
import { EventBus } from '../../server/events.js';

// Stored and deflated ZIPs, including malformed headers, without external tooling.
export function zip(files) {
  const data = [], index = [];
  let offset = 0, length = 0;
  for (const [name, source, options = {}] of files) {
    const raw = Buffer.from(source);
    const bytes = options.deflate ? deflateRawSync(raw) : raw;
    const local = Buffer.alloc(30);
    const central = Buffer.alloc(46);
    const filename = Buffer.from(name);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(options.deflate ? 8 : 0, 8);
    local.writeUInt32LE(options.crc ?? crc32(raw), 14);
    local.writeUInt32LE(bytes.length, 18);
    local.writeUInt32LE(options.claim ?? raw.length, 22);
    local.writeUInt16LE(filename.length, 26);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(0x314, 4);
    local.copy(central, 6, 4, 30);
    central.writeUInt32LE((options.mode ?? 0o100644) * 65536, 38);
    central.writeUInt32LE(offset, 42);
    index.push(central, filename);
    length += central.length + filename.length;
    data.push(local, filename, bytes);
    offset += local.length + filename.length + bytes.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...data, ...index, end]);
}

export async function fixture(t, core = 'fabric', otherCore = core) {
  const forge = ['forge', 'neoforge'].includes(core);
  const endpoint = forge ? 'forge-audit' : core === 'fabric' ? 'fabric-audit' : 'plugin-audit';
  const dataDir = mkdtempSync(join(tmpdir(), 'audit-fixture-'));
  const config = loadConfig({ MC001_DATA_DIR: dataDir });
  const db = openDatabase(config.dbFile, fileURLToPath(new URL('../../db/migrations/', import.meta.url)));
  const bus = new EventBus();
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const instanceService = new InstanceService({ instances, dataDir, bus, audit });
  const create = (name, core) => instanceService.create({ name, core, mcVersion: '1.21.4' }).id;
  const a = create('PRIVATE-A', core);
  const b = create('PRIVATE-B', otherCore);
  const vanilla = create('PRIVATE-V', 'vanilla');
  const directory = id => join(instances.get(id).rootDir, endpoint === 'plugin-audit' ? 'plugins' : 'mods');
  const put = (name, data, id = a) => writeFileSync(join(directory(id), name), data);
  const admin = randomBytes(32).toString('hex');
  const tokenStore = new SessionStore({ db, staticToken: admin });
  const issue = (id, scopes = ['operate']) => tokenStore.redeem(tokenStore.createPairingCode({ scopes, instanceIds: [id] }));
  const services = { instances, instanceService, audit, instanceLocks: new InstanceLocks({ db }),
    bindings: { activeForInstance: () => null }, coreReceipts: { getActive: () => null } };
  const { server } = createApp({ config, bus, services, tokenStore });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port + '/api/v1';
  async function request({ id = a, token = admin, method = 'POST', body = {}, query = '', status = 200, path } = {}) {
    const res = await fetch(origin + (path ?? '/instances/' + id + '/components/' + endpoint) + query, {
      method, headers: { 'content-type': 'application/json', ...(token && { authorization: 'Bearer ' + token }) },
      body: method === 'POST' ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    assert.equal(res.status, status, text);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.doesNotMatch(text, /PRIVATE|audit-fixture-|\.jar|https?:|[\\/]Users[\\/]|INJECTED/);
    return JSON.parse(text);
  }
  return { request, a, b, vanilla, directory, origin, put, issue, tokenStore, services, dataDir, db, bus };
}
