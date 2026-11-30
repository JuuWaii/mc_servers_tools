// Benign sandbox network proof under the exact policy. No Java/Minecraft.
import net from 'node:net';
const port = Number(process.argv[2] ?? 36543);
const results = { bindExact: null, bindWildcard: null, outboundExternal: null, outboundPrivate: null };
const codeOf = (e) => e?.code ?? 'ERROR';
await new Promise((resolve) => {
  const s = net.createServer();
  s.once('error', (e) => { results.bindExact = codeOf(e); resolve(); });
  s.listen({ host: '127.0.0.1', port }, () => { results.bindExact = 'SUCCESS'; s.close(() => resolve()); });
});
await new Promise((resolve) => {
  const s = net.createServer();
  s.once('error', (e) => { results.bindWildcard = codeOf(e); resolve(); });
  s.listen({ host: '0.0.0.0', port }, () => { results.bindWildcard = 'SUCCESS'; s.close(() => resolve()); });
});
for (const [key, host] of [['outboundExternal', '192.0.2.1'], ['outboundPrivate', '10.255.255.1']]) {
  await new Promise((resolve) => {
    const c = net.connect({ host, port: 443 });
    c.once('connect', () => { results[key] = 'SUCCESS'; c.destroy(); resolve(); });
    c.once('error', (e) => { results[key] = codeOf(e); resolve(); });
    setTimeout(() => { c.destroy(); results[key] ??= 'TIMEOUT'; resolve(); }, 1000).unref();
  });
}
console.log('RESULT ' + JSON.stringify(results));
