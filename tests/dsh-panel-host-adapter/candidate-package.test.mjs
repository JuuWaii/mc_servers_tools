// Round31 detached candidate package smoke. No DSH profile, install, activation,
// live app, secrets, or network. This is NOT proof that a real Cordis loader
// activates the package; that remains unverified by design.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import vm from 'node:vm';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const PKG_DIR = path.join(REPO, 'dsh-panel-candidate');

test('candidate package manifest is scoped, packaged, and declares exact DSH bundle/client contract', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PKG_DIR, 'package.json'), 'utf8'));
  assert.equal(pkg.name, '@mc/dsh-panel-candidate');
  assert.equal(pkg.private, true);
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml');
  assert.equal(pkg.dsh.client.platform, 'web');
  assert.equal(pkg.dsh.client.immediately, true);
  assert.deepEqual(pkg.dsh.client.inject, ['@deepseek-ai/dsh-client-ui-sidebar', '@deepseek-ai/dsh-client-ui-layout']);
  assert.equal(pkg.engines.dsh, '0.2.2-rc.3 || 0.2.2-rc.5');
  assert.equal(/[*xX]|>=|\^|~/.test(pkg.engines.dsh), false, 'no wildcard/open version range');
  for (const file of ['index.js', 'client.js', 'cordis.patch.yml', 'lib/enrollment.mjs', 'lib/redeem-bridge.mjs', 'lib/sidebar-dto.mjs', 'lib/pinned-tls.mjs']) {
    assert.equal(fs.existsSync(path.join(PKG_DIR, file)), true, file);
  }
});

test('candidate engines admit exactly rc.3 OR rc.5 using installed semver', (t) => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PKG_DIR, 'package.json'), 'utf8'));
  const range = pkg.engines.dsh;
  const alternatives = range.split('||').map((value) => value.trim());
  assert.deepEqual(alternatives, ['0.2.2-rc.3', '0.2.2-rc.5']);
  assert.equal(alternatives.includes('*'), false);
  const install = process.env.DSH_INSTALL_DIR;
  const node = process.env.DSH_NODE_EXECUTABLE;
  if (!install || !node) { t.skip('installed DSH environment not available; semver inspection skipped'); return; }
  const script = `
    const fs = require('node:fs');
    const path = require('node:path');
    const install = process.env.DSH_INSTALL_DIR;
    const pkg = JSON.parse(fs.readFileSync(path.join(install, 'package.json'), 'utf8'));
    const semver = require(path.join(install, '..', '..', 'semver'));
    const versions = ['0.2.2-rc.3', '0.2.2-rc.5', '0.2.2-rc.4', '0.2.2-rc.6', '0.2.2', '0.2.3'];
    process.stdout.write(JSON.stringify({
      version: pkg.version,
      range: process.env.CANDIDATE_ENGINE_RANGE,
      satisfies: Object.fromEntries(versions.map(v => [v, semver.satisfies(v, process.env.CANDIDATE_ENGINE_RANGE)])),
    }));
  `;
  let inspection;
  try {
    inspection = JSON.parse(execFileSync(node, ['-e', script], {
      encoding: 'utf8',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', CANDIDATE_ENGINE_RANGE: range },
      timeout: 15000,
    }));
  } catch { t.skip('installed DSH semver inspection unavailable'); return; }
  assert.equal(inspection.range, range);
  assert.equal(inspection.satisfies['0.2.2-rc.3'], true);
  assert.equal(inspection.satisfies['0.2.2-rc.5'], true);
  for (const version of ['0.2.2-rc.4', '0.2.2-rc.6', '0.2.2', '0.2.3']) assert.equal(inspection.satisfies[version], false, version);
  assert.equal(inspection.satisfies[inspection.version], true, `installed ${inspection.version} must satisfy ${range}`);
});


test('candidate formal default patch injects connection/credentials and stays disabled', () => {
  const patch = fs.readFileSync(path.join(PKG_DIR, 'cordis.patch.yml'), 'utf8');
  assert.match(patch, /id:\s*mc-panel-candidate/);
  assert.match(patch, /inject:\s*\n\s*-\s*connection\s*\n\s*-\s*credentials/);
  assert.match(patch, /config:\s*\{\}/);
  assert.equal(/enabled:\s*true/.test(patch), false, 'default patch must stay off');
});

test('npm pack includes the self-contained Host/Client/lib files and no outside imports', () => {
  const out = execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: PKG_DIR, encoding: 'utf8' });
  const parsed = JSON.parse(out);
  const files = parsed[0].files.map((entry) => entry.path);
  for (const wanted of ['index.js', 'client.js', 'cordis.patch.yml', 'lib/enrollment.mjs', 'lib/redeem-bridge.mjs', 'lib/sidebar-dto.mjs', 'lib/pinned-tls.mjs']) {
    assert.ok(files.includes(wanted), wanted);
  }
  for (const file of files.filter((name) => name.endsWith('.mjs') || name.endsWith('.js'))) {
    const source = fs.readFileSync(path.join(PKG_DIR, file), 'utf8');
    assert.equal(/from\s+['"]\.\.\//.test(source), false, `${file} imports outside package`);
  }
  const client = fs.readFileSync(path.join(PKG_DIR, 'client.js'), 'utf8');
  assert.match(client, /__ModuleLoader__\.load/);
  assert.ok(client.includes("@mc/dsh-panel-candidate"));
  assert.ok(client.includes("const ROUTE = '/api/mc-tools-candidate'"));
  assert.ok(client.includes('/instances'));
  assert.ok(client.includes('/meta'));
  assert.ok(client.includes("sidebar.panellist"));
  assert.equal(client.includes('/actions'), false);
});

test('candidate client is localized, marks unpaired/read-only, and classifies DTO failures without actions', async () => {
  const source = fs.readFileSync(path.join(PKG_DIR, 'client.js'), 'utf8');
  for (const marker of ["ctx.locale.register", "'locale'", '未配对', '只读', 'classifyPanelResponses']) assert.ok(source.includes(marker), marker);
  assert.equal(source.includes('/actions'), false);
  let loaded = null;
  const context = { window: { __ModuleLoader__: { load: (value) => { loaded = value; } } }, console };
  vm.runInNewContext(source, context);
  assert.ok(loaded);
  const fakeReact = { createElement() {}, useState() { return [{ status: 'loading' }, () => {}]; }, useEffect() {} };
  const mod = loaded.factory(() => fakeReact);
  assert.equal(Array.from(mod.inject).join(','), 'slots,locale');
  assert.equal(typeof mod.classifyPanelResponses, 'function');
  assert.equal(mod.classifyPanelResponses({ ok: false, status: 503, body: { error: { code: 'NOT_CONFIGURED' } } }, { ok: false, status: 503, body: { error: { code: 'NOT_CONFIGURED' } } }).status, 'unpaired');
  for (const code of ['GRANT_INVALID','GRANT_EXPIRED']) {
    assert.equal(mod.classifyPanelResponses(null,{ok:false,status:502,body:{error:{code}}}).status,'unpaired');
  }
  const ready = mod.classifyPanelResponses(
    { ok: true, status: 200, body: { backend: { version: '0.1.13' } } },
    { ok: true, status: 200, body: { items: [{ id: 'i', name: 'A', state: 'stopped' }] } },
  );
  assert.equal(ready.status, 'ready');
  assert.equal(ready.backend, '0.1.13');
  assert.equal(ready.items.length, 1);
  assert.equal(mod.classifyPanelResponses({ ok: false, status: 502, body: { error: { code: 'BACKEND_STATUS' } } }, { ok: false, status: 502, body: null }).status, 'error');
  const locales = [];
  const registrations = [];
  const ctx = {
    effect(fn) { return fn(); },
    locale: { register(ns, copy) { locales.push([ns, copy]); }, bind() { return (key) => `zh:${key}`; } },
    slots: {
      inject(name, fn) { if (name === 'sidebar.panellist') fn(); else if (typeof fn === 'function') { const it = fn(); try { it.next(); } catch {} } },
      register(spec) { registrations.push(spec); },
    },
  };
  mod.apply(ctx);
  assert.equal(locales[0][0], 'mc-panel-candidate');
  assert.equal(locales[0][1].zh.unpaired, '未配对');
  assert.equal(locales[0][1].en.unpaired, 'Unpaired');
  assert.ok(registrations.some((r) => r.name === 'sidebar.panellist' && r.label() === 'zh:label'));
  assert.ok(registrations.some((r) => r.name === 'main' && r.key === 'mc-panel-candidate'));
});

test('detached fake-ctx smoke: Host entry registers only exact owner routes, no tools/secrets', async () => {
  const routes = [];
  const connection = { fetch: { register: (route) => { routes.push(route); return async () => { const i = routes.indexOf(route); if (i >= 0) routes.splice(i, 1); }; } }, requestRejection: () => undefined, allowsRemoteAuthorities: false };
  const credentials = { async readRecord() { return undefined; }, async modifyRecord() { throw new Error('not used'); }, async deleteRecord() {} };
  const disposers = [];
  const ctx = {
    get(name) {
      if (name === 'connection') return connection;
      if (name === 'credentials') return credentials;
      return undefined;
    },
    effect(fn, _label) { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose); return dispose; },
  };
  const mod = await import(pathToFileURL(path.join(PKG_DIR, 'index.js')).href);
  mod.apply(ctx, {
    enabled: true,
    backendOrigin: 'https://127.0.0.1:31000',
    allowedOwnerOrigin: 'https://127.0.0.1:60434',
    caPem: 'test-ca-public',
    expectedSpkiSha256: 'b'.repeat(64),
  });
  assert.deepEqual(routes.map((route) => route.path).sort(), ['/api/mc-tools-candidate/enroll', '/api/mc-tools-candidate/instances', '/api/mc-tools-candidate/meta'].sort());
  assert.equal(routes.find((route) => route.path === '/api/mc-tools-candidate/enroll').methods.join(','), 'POST');
  for (const route of routes.filter((route) => route.path.startsWith('/api/mc-tools-candidate/') && route.path !== '/api/mc-tools-candidate/enroll')) assert.deepEqual(route.methods, ['GET']);
  const listRoute = routes.find((route) => route.path === '/api/mc-tools-candidate/instances');
  const res = await listRoute.fetch(new Request('http://dsh.internal/api/mc-tools-candidate/instances', { headers: { host: '127.0.0.1:60434', 'sec-fetch-site': 'same-origin' } }));
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.error.code, 'NOT_CONFIGURED');
  assert.equal(JSON.stringify(body).includes('test-ca-public'), false);  for (const dispose of disposers) await dispose();
  assert.equal(routes.length, 0);
});

test('vendor copies are deterministic/synced; pinned transport is candidate-owned Node module', () => {
  const pairs = [
    ['dsh-panel-enrollment/host-enrollment.mjs', 'lib/enrollment.mjs'],
    ['dsh-panel-enrollment/panel-redeem-bridge.mjs', 'lib/redeem-bridge.mjs'],
    ['dsh-panel-enrollment/sidebar-dto-adapter.mjs', 'lib/sidebar-dto.mjs'],
  ];
  for (const [source, target] of pairs) {
    const sourceText = fs.readFileSync(path.join(REPO, source), 'utf8');
    let expected = sourceText.split('mc-tools/panel-grant').join('mc-tools-candidate/panel-grant');
    expected = expected.split("production should pass credentialKey('mc-tools','panel-grant')").join("production must pass credentialKey('mc-tools-candidate','panel-grant') for exactly this package-owned key");
    const actual = fs.readFileSync(path.join(PKG_DIR, target), 'utf8');
    assert.equal(actual, expected, `${target} out of sync; run dsh-panel-candidate/scripts/sync-vendor.mjs`);
  }
  const pinned = fs.readFileSync(path.join(PKG_DIR, 'lib/pinned-tls.mjs'), 'utf8');
  assert.equal(/from\s+['"][^'"]*tests\//.test(pinned), false, 'pinned module must not import tests');
  assert.equal(/Test prototype ONLY/.test(pinned), false, 'pinned module is candidate-owned, not test-only');
  assert.equal(/from\s+['"][^'"]*\.\.\//.test(pinned), false, 'pinned module is self-contained');
});

test('candidate cannot read/write the legacy/active mc-tools/panel-grant key; exact candidate key only', async () => {
  const dto = await import(pathToFileURL(path.join(PKG_DIR, 'lib/sidebar-dto.mjs')).href);
  const enrollment = await import(pathToFileURL(path.join(PKG_DIR, 'lib/enrollment.mjs')).href);
  assert.equal(dto.PANEL_GRANT_KEY, 'mc-tools-candidate/panel-grant');
  assert.equal(enrollment.PANEL_GRANT_KEY, 'mc-tools-candidate/panel-grant');
  assert.throws(() => dto.createSidebarDtoAdapter({ connection: { fetch: { register: () => async () => {} }, requestRejection: () => undefined, allowsRemoteAuthorities: false }, credentials: { readRecord: async () => undefined }, grantKey: 'mc-tools/panel-grant', allowedOwnerOrigin: 'https://127.0.0.1:60434', backendOrigin: 'https://127.0.0.1:31000', ca: 'ca', expectedSpkiSha256: 'b'.repeat(64), request: async () => ({}) }), (e) => e.code === 'BAD_GRANT_KEY');
  assert.throws(() => enrollment.createHostEnrollmentService({ connection: { fetch: { register: () => async () => {} }, requestRejection: () => undefined, allowsRemoteAuthorities: false }, credentials: { readRecord: async () => undefined, modifyRecord: async () => undefined, deleteRecord: async () => {} }, redeem: async () => ({}), allowedOwnerOrigin: 'https://127.0.0.1:60434', backendOrigin: 'https://127.0.0.1:31000', grantKey: 'mc-tools/panel-grant' }), (e) => e.code === 'BAD_GRANT_KEY');
});

test('candidate missing explicit owner origin fails closed; partial route registration cleans up', async () => {
  const routes = [];
  const makeCtx = (failOn) => ({
    get(name) {
      if (name === 'connection') return { fetch: { register: (route) => { if (failOn && route.path.endsWith(failOn)) throw new Error('registration failed'); routes.push(route); return async () => { const i = routes.indexOf(route); if (i >= 0) routes.splice(i, 1); }; } }, requestRejection: () => undefined, allowsRemoteAuthorities: false };
      if (name === 'credentials') return { readRecord: async () => undefined, modifyRecord: async () => undefined, deleteRecord: async () => {} };
      return undefined;
    },
    effect(fn) { return fn(); },
  });
  const mod = await import(pathToFileURL(path.join(PKG_DIR, 'index.js')).href);
  const base = { enabled: true, backendOrigin: 'https://127.0.0.1:31000', caPem: 'test-ca-public', expectedSpkiSha256: 'b'.repeat(64) };
  mod.apply(makeCtx(null), base);
  assert.deepEqual(routes, []);
  await assert.rejects(async () => mod.apply(makeCtx('/meta'), { ...base, allowedOwnerOrigin: 'https://127.0.0.1:60434' }), /registration failed/);
  assert.deepEqual(routes, [], 'partial routes must be disposed');
});

test('candidate config with missing non-secret fields registers nothing (default off)', async () => {
  const routes = [];
  const ctx = {
    get(name) { return name === 'connection' ? { fetch: { register: (route) => { routes.push(route); return async () => {}; } }, requestRejection: () => undefined, allowsRemoteAuthorities: false } : name === 'credentials' ? { readRecord: async () => undefined } : undefined; },
    effect(fn) { return fn(); },
  };
  const mod = await import(pathToFileURL(path.join(PKG_DIR, 'index.js')).href);
  mod.apply(ctx, {});
  assert.deepEqual(routes, []);
});
