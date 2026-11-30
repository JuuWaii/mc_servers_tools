/**
 * TEST-ONLY 独立临时后端：按 runtime mount 语义挂载 /api/v1/ai/*，供 frontend 本地 fixture 联调。
 * 明确标记 stub provider（__testOnly），不真实外发；paid 501；实例根只来自 instanceService。
 * 生产不得使用本文件。
 */
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_STATIC = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../frontend/dist');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.ico': 'image/x-icon' };

function serveStatic(staticDir, url, res) {
  if (!staticDir || !existsSync(staticDir)) return false;
  const rel = url.pathname === '/app' ? 'index.html' : url.pathname.replace(/^\/app\/?/, '');
  const target = normalize(join(staticDir, rel));
  if (!target.startsWith(staticDir)) return false;
  const file = existsSync(target) && !target.endsWith('/') ? target : join(staticDir, 'index.html');
  if (!existsSync(file)) return false;
  res.writeHead(200, {
    'content-type': MIME[extname(file)] ?? 'application/octet-stream',
    'cache-control': 'no-store',
    'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'",
  });
  res.end(readFileSync(file));
  return true;
}
import { handle } from './routes.mjs';

export function createFixture({ dataDir } = {}) {
  const base = dataDir ?? mkdtempSync(join(tmpdir(), 'mc-ai-fixture-'));
  const roots = {};
  for (const id of ['demo-a', 'demo-b']) {
    const root = join(base, id); mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'config.json'), JSON.stringify({ motd: '欢迎 %s 来到服务器', 'max-players': 20 }, null, 2) + '\n');
    roots[id] = root;
  }
  const session = { actor: 'fixture-admin', sessionId: 'fixture-session', scopes: ['operate'], instanceIds: null };
  const provider = {
    __testOnly: true,
    resolve: (r) => r,
    translate: async (spec) => spec.text.replace(/[\u4e00-\u9fff]/g, '译'),
  };
  const config = { ai: { overlayDir: join(base, 'overlay'), timeoutMs: 5000, maxChars: 40000, maxCalls: 10, maxTokens: 10000, translatorProvider: 'bing' } };
  return { base, roots, session, provider, config };
}
export function startFixtureServer({ port = 0, dataDir, staticDir = DEFAULT_STATIC } = {}) {
  const f = createFixture({ dataDir });
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/api/v1/meta') {
      const instances = Object.keys(f.roots).map((id) => ({ id, name: `Demo ${id.slice(-1).toUpperCase()}`, state: 'stopped' }));
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({
        ok: true, version: 'ai-fixture', instances: { count: instances.length, items: instances },
        capabilities: { ai: { overlay: true, planFile: true, applyFile: true, translateProvider: false, outboundStub: true, paid: false } },
      })); return;
    }
    if (url.pathname === '/app' || url.pathname.startsWith('/app/')) {
      if (serveStatic(staticDir, url, res)) return;
      res.writeHead(404).end('frontend/dist not built'); return;
    }
    const claimed = await handle({
      req, res, url, session: f.session, parts: url.pathname.split('/').slice(1),
      services: { translator: f.provider, instanceService: { rootFor: (id) => f.roots[id] } }, config: f.config,
    });
    if (!claimed) res.writeHead(404).end();
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve({
    url: `http://127.0.0.1:${server.address().port}`, ...f, close: () => new Promise((r) => server.close(r)),
  })));
}
if (import.meta.url === `file://${process.argv[1]}`) {
  if (process.env.MC_AI_FIXTURE !== '1') { console.error('TEST-ONLY harness: set MC_AI_FIXTURE=1'); process.exit(1); }
  const { url, roots } = await startFixtureServer({ port: Number(process.env.PORT) || 0 });
  console.log(JSON.stringify({ url, app: `${url}/app`, instances: Object.keys(roots) }));
}
