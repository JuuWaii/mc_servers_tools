/**
 * Standalone/linked-local bundle module resolution tests (R8).
 * A profile `link:` bundle is imported from its checkout, so it must not rely on
 * @deepseek-ai/* bare imports; these tests import it with plain Node.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const BUNDLE = new URL('../../dsh-bundle/', import.meta.url);

function fakeContext() {
  const tools = [];
  const routes = [];
  const effects = [];
  const ctx = {
    get(name) {
      if (name === 'webServer') return { register: (options) => { routes.push({ ...options, channel: 'webServer' }); return () => {}; } };
      if (name === 'connection') return {
        fetch: {
          register: (route) => {
            // Mirror dsh-client-connection assertFetchRoute: path must be API_PATH-prefixed with valid segments.
            const suffix = route.path.startsWith('/api/') ? route.path.slice('/api/'.length) : '';
            const valid = suffix.length > 0 && suffix.split('/').every((segment) => /^[A-Za-z0-9._~-]+$/.test(segment));
            if (!valid) throw new Error(`connection: invalid exact Fetch route ${JSON.stringify(route.path)}`);
            routes.push({ ...route, channel: 'connection' });
            return () => {};
          },
        },
      };
      if (name === 'translator') return null;
      return undefined;
    },
    credentials: { readRecord: async () => ({ kind: 'api-key', key: 'test-token' }) },
    tools: { register: (definition) => { tools.push(definition); return () => {}; } },
    effect: (fn) => { effects.push(fn); const d = fn(); return () => { d?.(); }; },
  };
  return { ctx, tools, routes, effects };
}

test('linked-local bundle imports with plain Node (no @deepseek-ai runtime dependency)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mc-bundle-link-'));
  cpSync(BUNDLE, dir, { recursive: true });
  const mod = await import(pathToFileURL(join(dir, 'index.js')).href);
  assert.equal(typeof mod.apply, 'function');
  assert.deepEqual(mod.inject, ['tools', 'credentials']);
  assert.equal(mod.Config, undefined, 'no Config export (schemastery import removed)');
  const source = readFileSync(join(dir, 'index.js'), 'utf8');
  assert.ok(!/from\s+['"]@deepseek-ai\//.test(source), 'no @deepseek-ai imports');
});

test('apply() registers public-shape tools and official webServer route', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mc-bundle-apply-'));
  cpSync(BUNDLE, dir, { recursive: true });
  const { apply } = await import(pathToFileURL(join(dir, 'index.js')).href);
  const { ctx, tools, routes } = fakeContext();
  apply(ctx, { backendURL: 'http://127.0.0.1:31000' });
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    'mc_ai_translate', 'mc_backup_create', 'mc_instance_action', 'mc_instances_list', 'mc_logs_tail',
  ]);
  for (const definition of tools) {
    assert.equal(definition.parameters.type, 'object');
    assert.equal(definition.output.schema.type, 'object');
    assert.equal(typeof definition.output.render, 'function');
    assert.equal(typeof definition.execute, 'function');
  }
  const bridgeRoutes = routes.filter((route) => route.channel === 'webServer');
  assert.equal(bridgeRoutes.length, 1);
  assert.equal(bridgeRoutes[0].kind, 'exact');
  assert.equal(bridgeRoutes[0].path, '/mc-tools/ai/dsh-bridge');
  assert.equal(typeof bridgeRoutes[0].handler, 'function');

  const fetchRoutes = routes.filter((route) => route.channel === 'connection');
  const paths = fetchRoutes.map((route) => route.path).sort();
  assert.deepEqual(paths, [
    '/api/mc-tools/actions',
    '/api/mc-tools/ai/apply',
    '/api/mc-tools/ai/confirm',
    '/api/mc-tools/ai/plan',
    '/api/mc-tools/instances',
    '/api/mc-tools/meta',
  ]);
  for (const route of fetchRoutes) {
    assert.ok(route.path.startsWith('/api/'), 'exact Fetch routes must be under the documented API_PATH');
    assert.ok(route.methods.length > 0);
  }
});

test('contract alignment: actions/JAR trust/EULA and AI challenge are wired', async () => {
  const source = readFileSync(new URL('index.js', BUNDLE), 'utf8');
  assert.match(source, /\/api\/v1\/instances\/\$\{encodeURIComponent\(instanceId\)\}\/actions/);
  assert.match(source, /trustJar/);
  assert.match(source, /EULA/);
  assert.match(source, /consentChallenge/);
  assert.match(source, /challenge/);
  assert.match(source, /\/api\/v1\/ai\/plan/);
  assert.match(source, /\/api\/v1\/ai\/confirm/);
  assert.match(source, /\/api\/v1\/ai\/apply/);
});

test('actual npm package is self-contained and imports with plain Node', async () => {
  const out = mkdtempSync(join(tmpdir(), 'mc-bundle-pack-'));
  execFileSync('npm', ['pack', '--pack-destination', out, '--silent'], { cwd: BUNDLE, stdio: 'pipe', timeout: 120000 });
  const tarball = readdirSync(out).find((name) => name.endsWith('.tgz'));
  assert.ok(tarball, 'npm pack produced a tarball');
  execFileSync('tar', ['-xzf', join(out, tarball), '-C', out], { stdio: 'pipe' });
  const unpacked = join(out, 'package');
  for (const file of ['index.js', 'client.js', 'host-contract.js', 'translator-provider.js', 'bridge-handler.js', 'cordis.patch.yml']) {
    assert.ok(readdirSync(unpacked).includes(file), `packaged ${file}`);
  }
  const packed = readFileSync(join(unpacked, 'index.js'), 'utf8');
  assert.ok(!/from\s+['"]@deepseek-ai\//.test(packed), 'packaged index has no @deepseek-ai imports');
  const mod = await import(pathToFileURL(join(unpacked, 'index.js')).href);
  assert.equal(typeof mod.apply, 'function');
});

test('client half uses the same configured /api mount as the Host exact routes', () => {
  const client = readFileSync(new URL('client.js', BUNDLE), 'utf8');
  assert.match(client, /const ROUTE = '\/api\/mc-tools'/);
  for (const endpoint of ['${ROUTE}/instances', '${ROUTE}/actions', '${ROUTE}/meta']) {
    assert.ok(client.includes(endpoint), endpoint);
  }
  assert.match(client, /if \(!response\.ok\)/, 'client checks public transport response status');
});

test('client Start is safely disabled and never sends start/trustJar/token', () => {
  const client = readFileSync(new URL('client.js', BUNDLE), 'utf8');
  assert.match(client, /disabled: true/, 'Start button is disabled');
  assert.ok(!/act\(item\.id, 'start'\)/.test(client), 'client never invokes start action');
  assert.ok(!/authorization/i.test(client), 'client never sends Authorization header');
  assert.match(client, /credentials: 'same-origin'/, 'uses same-origin Cookie transport');
  assert.ok(!/trustJar\s*:/.test(client), 'no trustJar field is ever constructed');
  assert.ok(client.includes('\\[::1\\]'), 'console link restricted to loopback hosts');
  assert.match(client, /noopener noreferrer/, 'local console opens safely');
});

test('client has a labeled loopback console fallback even when meta fails', () => {
  const client = readFileSync(new URL('client.js', BUNDLE), 'utf8');
  assert.match(client, /DEFAULT_CONSOLE_URL = 'http:\/\/127\.0\.0\.1:31000\/app'/);
  assert.match(client, /const consoleUrl = metaConsole \?\? DEFAULT_CONSOLE_URL/);
  assert.match(client, /href: consoleUrl/, 'console link always renders');
  assert.match(client, /tokenMissing/, 'uses tokenMissing copy for NO_BACKEND_TOKEN');
  assert.match(client, /NO_BACKEND_TOKEN/);
});

test('client Stop is state-gated and action errors preserve the list', () => {
  const client = readFileSync(new URL('client.js', BUNDLE), 'utf8');
  assert.match(client, /const running = item\.state === 'running'/);
  assert.match(client, /disabled: !running/);
  assert.match(client, /setActionError/);
  const actBody = client.slice(client.indexOf('const act = async'), client.indexOf('const backendVersion'));
  assert.ok(!/setState\(\{ status: 'error'/.test(actBody), 'action failures do not blank the list');
});

test('client avoids hardcoded backend/candidate status and handles string core', () => {
  const client = readFileSync(new URL('client.js', BUNDLE), 'utf8');
  assert.ok(!client.includes('0.1.11'), 'no hardcoded dev version');
  assert.ok(!/backendCandidate|backendDev/.test(client), 'no hardcoded candidate/dev labels');
  assert.match(client, /typeof core === 'string'/, 'core may be a string or object');
  assert.match(client, /startPanelNote/);
  assert.match(client, /startAgentNote/);
});

test('Host meta route is curated and tight', () => {
  const source = readFileSync(new URL('index.js', BUNDLE), 'utf8');
  assert.match(source, /\/api\$\{ROUTE_PREFIX\}\/meta/);
  assert.match(source, /'mc-tools\/meta@1'/);
  assert.match(source, /startRequiresLocalConsole: true/);
  assert.match(source, /console: loopback \? \{ url:/);
  const metaBlock = source.slice(source.indexOf("path: `/api${ROUTE_PREFIX}/meta`"), source.indexOf("path: `/api${ROUTE_PREFIX}/actions`"));
  assert.ok(!/token|authorization|key/i.test(metaBlock), 'meta response path exposes no credentials/token');
});

test('client half uses public module-loader/slot API and has no bare imports', () => {
  const source = readFileSync(new URL('client.js', BUNDLE), 'utf8');
  assert.match(source, /window\.__ModuleLoader__\.load/);
  assert.match(source, /sidebar\.panellist/);
  assert.match(source, /name:\s*'main'/);
  assert.match(source, /id:\s*'mc-tools'/);
  assert.ok(!/from\s+['"]@deepseek-ai\//.test(source));
  // Browser execution remains unverified until the bundle is mounted; see docs.
});
