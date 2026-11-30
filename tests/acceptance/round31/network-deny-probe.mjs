// Benign no-network probe under deny-all sandbox. No Java/Minecraft.
import net from 'node:net';
const port = Number(process.argv[2] ?? 36543);
const results = { bindLoopback: null, bindWildcard: null, outboundLoopback: null, outboundExternal: null };
const codeOf = (e) => e?.code ?? 'ERROR';
const strictDeny = (e) => Boolean(e) && (e.code === 'EPERM' || e.code === 'EACCES');
await new Promise((resolve) => {
  const s = net.createServer();
  s.once('error', (e) => { results.bindLoopback = codeOf(e); resolve(); });
  s.listen({ host: '127.0.0.1', port }, () => { results.bindLoopback = 'SUCCESS'; s.close(() => resolve()); });
});
await new Promise((resolve) => {
  const s = net.createServer();
  s.once('error', (e) => { results.bindWildcard = codeOf(e); resolve(); });
  s.listen({ host: '0.0.0.0', port }, () => { results.bindWildcard = 'SUCCESS'; s.close(() => resolve()); });
});
await new Promise((resolve) => {
  const c = net.connect({ host: '127.0.0.1', port });
  c.once('connect', () => { results.outboundLoopback = 'SUCCESS'; c.destroy(); resolve(); });
  c.once('error', (e) => { results.outboundLoopback = codeOf(e); resolve(); });
  setTimeout(() => { c.destroy(); results.outboundLoopback ??= 'TIMEOUT'; resolve(); }, 800).unref();
});
await new Promise((resolve) => {
  const c = net.connect({ host: '192.0.2.1' /* RFC5737 TEST-NET-1; not a real service */, port: 443 });
  c.once('connect', () => { results.outboundExternal = 'SUCCESS'; c.destroy(); resolve(); });
  c.once('error', (e) => { results.outboundExternal = codeOf(e); resolve(); });
  setTimeout(() => { c.destroy(); results.outboundExternal ??= 'TIMEOUT'; resolve(); }, 1200).unref();
});
console.log('RESULT ' + JSON.stringify(results));
