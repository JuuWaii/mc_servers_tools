// Harmless loopback probe executed under the exact sandbox profile. It opens
// one listener on 127.0.0.1:<port>, proves inbound handshake, then proves that
// other-loopback/wildcard binds, other-loopback outbound, and external outbound
// are denied. No Java/Minecraft, no external successful connection.
import net from 'node:net';

const port = Number(process.argv[2]);
if (!Number.isInteger(port) || port < 30000 || port > 65535) throw new Error('bad port');
const results = { handshake: false, otherBindDenied: false, wildcardBindDenied: false, otherOutboundDenied: false, externalDenied: false, otherOutboundCode: null, externalCode: null };
const server = net.createServer((socket) => { socket.end('OK'); });
await new Promise((resolve, reject) => { server.once('error', reject); server.listen({ host: '127.0.0.1', port }, resolve); });
process.stdout.write('READY\n');
await new Promise((resolve) => process.stdin.once('data', resolve));

// Inbound handshake on the exact allowed loopback port.
results.handshake = await new Promise((resolve) => {
  const c = net.connect({ host: '127.0.0.1', port }, () => {});
  let got = '';
  c.on('data', (b) => { got += b; });
  c.on('close', () => resolve(got === 'OK'));
  c.on('error', () => resolve(false));
});
await new Promise((resolve) => server.close(resolve));

// Strict proof: only EPERM/EACCES count as policy denial. ECONNREFUSED/timeouts
// are NOT proof and must remain false/unproven.
const policyDenied = (err) => Boolean(err) && (err.code === 'EPERM' || err.code === 'EACCES');
// Bind another loopback port must be denied.
results.otherBindDenied = await new Promise((resolve) => {
  const s = net.createServer();
  s.once('error', (e) => resolve(policyDenied(e)));
  s.listen({ host: '127.0.0.1', port: port + 1 }, () => { s.close(); resolve(false); });
});
// Wildcard bind on the allowed port must be denied (profile only allows localhost).
results.wildcardBindDenied = await new Promise((resolve) => {
  const s = net.createServer();
  s.once('error', (e) => resolve(policyDenied(e)));
  s.listen({ host: '0.0.0.0', port }, () => { s.close(); resolve(false); });
});
// Outbound to another loopback port must be denied.
results.otherOutboundDenied = await new Promise((resolve) => {
  const c = net.connect({ host: '127.0.0.1', port: port + 1 });
  c.once('connect', () => { c.destroy(); resolve(false); });
  c.once('error', (e) => { results.otherOutboundCode = e.code ?? 'ERROR'; resolve(policyDenied(e)); });
  setTimeout(() => { c.destroy(); resolve(false); }, 800).unref();
});
// External outbound must be denied; timeout is treated as fail-closed.
results.externalDenied = await new Promise((resolve) => {
  const c = net.connect({ host: '1.1.1.1', port: 443 });
  c.once('connect', () => { c.destroy(); resolve(false); });
  c.once('error', (e) => { results.externalCode = e.code ?? 'ERROR'; resolve(policyDenied(e)); });
  setTimeout(() => { c.destroy(); resolve(false); }, 1200).unref();
});
process.stdout.write('RESULT ' + JSON.stringify(results) + '\n');
