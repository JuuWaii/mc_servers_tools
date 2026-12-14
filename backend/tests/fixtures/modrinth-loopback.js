import dns from 'node:dns/promises';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';

// Keep the production lookup, response limits and policy. Route only the
// final transport into this test's loopback server, with no external DNS.
export async function modrinthLoopback(t, handler) {
  const requests = [];
  const upstream = createServer(handler);
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const resolve = t.mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }]);
  syncBuiltinESMExports();
  t.after(() => {
    resolve.mock.restore();
    syncBuiltinESMExports();
    return new Promise(done => upstream.close(done));
  });
  t.mock.method(https, 'request', (options, cb) => {
    requests.push(options);
    return request({ ...options, protocol: 'http:', hostname: '127.0.0.1', port: upstream.address().port }, cb);
  });
  return requests;
}
