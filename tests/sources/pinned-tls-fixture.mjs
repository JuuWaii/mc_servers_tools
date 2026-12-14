import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { Agent, createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:tls';

const host = 'maven.neoforged.net';

// Real TLS and Agent lifecycle. Route only the TCP dial to loopback and
// report its synthetic public endpoint, preserving SNI and certificate checks.
export async function fixture(t, handler, { isolatedRequests = false } = {}) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'loader-https-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=' + host, '-addext', 'subjectAltName=DNS:' + host + ',DNS:libraries.minecraft.net,DNS:cdn.modrinth.com',
    '-keyout', 'test.key', '-out', 'test.crt'], { cwd: root, stdio: 'pipe' });
  const cert = await readFile(join(root, 'test.crt'));
  const requests = [], sockets = [];
  const server = createServer({ cert, key: await readFile(join(root, 'test.key')) }, (req, res) => {
    requests.push(req);
    handler(req, res, requests.length);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  t.mock.method(Agent.prototype, 'createConnection', function (options) {
    assert.equal(options.port, 443);
    if (isolatedRequests && !this.keepAlive) {
      // Ineligible pack entries use agent:false and TLS defaults.
      assert.notEqual(options.rejectUnauthorized, false);
    } else {
      assert.equal(options.rejectUnauthorized, true);
      assert.equal(this.maxCachedSessions, 0);
    }
    let endpoint;
    options.lookup(options.host, {}, (error, address) => { assert.ifError(error); endpoint = address; });
    const socket = connect({
      host: '127.0.0.1', port: server.address().port, ca: cert, servername: options.servername,
      rejectUnauthorized: true,
    });
    Object.defineProperties(socket, {
      remoteAddress: { value: endpoint, configurable: true }, remotePort: { value: 443, configurable: true },
    });
    sockets.push(socket);
    return socket;
  });
  return { root, sockets, requests };
}
