// Real loopback transfers, retry feedback and loader group progress.
// The UI reads the authenticated download API. No external requests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { managedLoaderSpec } from '../../backend/runtime/managed-loader-spec.js';
import { prepareLoaderLibraries } from '../../backend/sources/loader-libraries.mjs';
import { resolve } from 'node:path';
import { loadConfig } from '../../backend/core/config.js';
import { createApp } from '../../backend/server/app.js';
import { EventBus } from '../../backend/server/events.js';
import { fixture, waitFor, digest, MiB } from '../sources/transfer-fixture.mjs';

assert.ok(process.argv[2], 'node tests/ui/transfer-retry.mjs PLAYWRIGHT_PROJECT');
const { chromium } = createRequire(resolve(process.argv[2], 'package.json'))('playwright-core');

async function openCenter(t, f) {
  const { center: transfers, root } = f;
  const token = randomBytes(32).toString('hex');
  const app = createApp({
    config: loadConfig({ MC001_DATA_DIR: root, MC001_PORT: '0' }),
    bus: new EventBus({ bufferSize: 10 }),
    services: { operations: { transfers }, instanceService: { list: () => ({ items: [], nextCursor: null }) } },
    tokenStore: {
      verify: value => value === 'Bearer ' + token
        ? { scopes: ['admin', 'read', 'operate'], instanceIds: null, sessionId: 'fixture' } : null,
      hasScope: (session, scope) => session.scopes.includes(scope),
    },
  });
  assert.ok(app.hasStatic, 'Build frontend first');
  const server = app.server.listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = await chromium.launch({
    executablePath: process.env.MC001_TEST_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true, env: { HOME: root, TMPDIR: root, PATH: process.env.PATH },
    args: ['--disable-sync', '--disable-background-networking', '--no-first-run'],
  });
  t.after(() => browser.close());
  const serverZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const page = await browser.newPage({ locale: 'zh-CN', timezoneId: serverZone === 'Asia/Tokyo' ? 'Pacific/Honolulu' : 'Asia/Tokyo', viewport: { width: 1024, height: 768 } });
  page.setDefaultTimeout(8000);
  const writes = [];
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.method() !== 'GET') writes.push([req.method(), url.pathname]);
    return route.continue();
  });
  const button = name => page.getByRole('button', { name, exact: true });
  const cap = async text => page.getByText('当前总上限 · ' + text, { exact: true }).waitFor();
  async function checkFit(width, colorScheme) {
    await page.setViewportSize({ width, height: 768 });
    await page.emulateMedia({ colorScheme });
    const fits = await page.locator('.transfer-toolbar').evaluate(el => {
      const box = el.getBoundingClientRect();
      return el.scrollWidth <= el.clientWidth + 1 && box.left >= 0 && box.right <= window.innerWidth + 1;
    });
    assert.ok(fits, 'transfer controls overflow at ' + width);
    console.log('controls fit', width, colorScheme);
  }

  await page.goto(origin + '/app/#/transfers');
  await button('会话令牌').click();
  await page.getByLabel('会话令牌', { exact: true }).fill(token);
  await button('使用此令牌').click();
  await cap('不限速');
  const pending = [];
  t.after(async () => {
    for (const job of pending) job.op.controller.abort();
    await Promise.allSettled(pending.map(job => job.done));
  });
  function download(kind, options) {
    const job = f.task(transfers, kind, null);
    job.op.createdAtMs = job.op.updatedAtMs = Date.now();
    job.done = job.start(options).then(async () => {
      assert.equal(digest(await readFile(job.dest)), f.sha256);
      job.op.state = 'succeeded';
    }).finally(() => transfers.finish(job.op));
    job.done.catch(() => {});
    pending.push(job);
    return job;
  }
  return { page, button, checkFit, download, errors, writes };
}

test('two waiting sources, one healthy file, pause, resume and automatic retries', { timeout: 40000 }, async t => {
  const requests = [];
  const f = await fixture(t, { size: 2 * MiB, policy(index) {
    requests.push(performance.now());
    return index < 2 ? { status: index ? 503 : 429, after: '10' } : {};
  } });
  const { page, button, checkFit, download, errors, writes } = await openCenter(t, f);
  const first = download('core.library.download');
  await waitFor(() => first.view()?.retryReason === 'rate-limit');
  const second = download('runtime.library.install');
  await waitFor(() => second.view()?.retryReason === 'unavailable');
  await button('刷新').click();
  const cores = page.getByRole('article').filter({ hasText: '下载服务端核心' });
  await cores.getByText(/来源限制请求频率，约 \d+ 秒后自动重试/).waitFor();
  await page.getByText(/来源暂时不可用，约 \d+ 秒后自动重试/).waitFor();
  const observed = await cores.getByText(/自动重试/).innerText();
  const third = download('core.installer.download');
  await third.done;
  await page.getByText('重连 2 项').waitFor();
  assert.equal(requests.length, 3);
  for (const [width, scheme] of [[320, 'dark'], [390, 'light'], [1280, 'light']]) {
    await checkFit(width, scheme);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (width === 320) {
      const toggle = page.getByRole('button', { name: /下载设置/ });
      const normal = page.getByRole('combobox', { name: '普通限速' });
      assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
      assert.equal(await normal.count(), 0);
      await toggle.click();
      await normal.waitFor();
      await toggle.click();
      assert.equal(await normal.count(), 0);
    }
  }
  await cores.getByText(observed).waitFor({ state: 'detached' });
  await cores.getByRole('button', { name: '暂停', exact: true }).click();
  await cores.getByText('已暂停', { exact: true }).waitFor();
  assert.equal(await cores.getByText(/自动重试/).count(), 0);
  await cores.getByRole('button', { name: '继续', exact: true }).click();
  await cores.getByText(/来源限制请求频率/).waitFor();
  await Promise.all([first.done, second.done]);
  await page.locator('.transfer-row[data-state="succeeded"]').nth(2).waitFor();
  assert.equal(requests.length, 5);
  assert.ok(requests[2] < requests[0] + 10000);
  assert.ok(requests[3] - requests[0] >= 9995 && requests[4] - requests[1] >= 9995);
  assert.equal(await page.getByText(/自动重试|重连 2 项/).count(), 0);
  assert.doesNotMatch(await page.locator('.transfers').innerText(), /not-for-display|https?:|private=/);
  assert.deepEqual(errors, []);
  assert.equal(writes.length, 2);
});

test('inspect real segments, pause, resume and verify the final hash', { timeout: 45000 }, async t => {
  const f = await fixture(t, { size: 21 * MiB + 133, policy: i => ({ delay: [70, 125, 96, 110][i] ?? 6 }) });
  await f.center.configure({ parallelism: 4 });
  const { page, button, checkFit, download, errors, writes } = await openCenter(t, f);
  const job = download('core.library.download', { displayName: 'minecraft-server-demo.jar' });
  await waitFor(() => job.view()?.segments?.filter(part => part.active).length === 4);
  await button('刷新').click();
  const row = page.getByRole('article').filter({ hasText: 'minecraft-server-demo.jar' });
  const summary = row.locator('summary').filter({ hasText: '分段详情' });
  await summary.focus();
  await page.keyboard.press('Enter');
  const list = row.getByRole('list', { name: '按文件位置排列的分段' });
  await list.waitFor();
  await list.getByText('传输中', { exact: true }).nth(3).waitFor();
  await waitFor(() => job.view()?.bytes >= 4 * MiB);
  await button('刷新').click();
  assert.equal(await row.getByRole('progressbar').count(), 1);
  for (const [width, scheme] of [[1220, 'light'], [390, 'dark'], [320, 'light']]) {
    await checkFit(width, scheme);
    assert.ok(await list.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth));
    assert.ok(await list.isVisible());
  }
  await button('暂停').click();
  const paused = page.locator('.transfer-row[data-state="paused"]');
  await paused.waitFor();
  const saved = job.view();
  assert.ok(saved.bytes > 0 && saved.segments.length >= 4 && !saved.segments.some(p => p.active));
  await paused.getByText(/分段详情/).click();
  await paused.getByText('已暂停', { exact: true }).nth(1).waitFor();
  const before = await paused.locator('ol').innerText();
  await button('刷新').click();
  assert.equal(before, await paused.locator('ol').innerText());
  assert.equal((await paused.locator('progress').getAttribute('value')), String(saved.bytes));
  await button('继续').click();
  await job.done;
  await page.locator('.transfer-row[data-state="succeeded"]').waitFor();
  assert.ok(job.view().resumedBytes >= saved.bytes && f.requests.length > 4);
  assert.equal(await summary.count(), 0);
  assert.equal(writes.length, 2);
  assert.deepEqual(errors, []);
  console.log('segment resume', saved.segments.length, saved.bytes, job.view().resumedBytes, f.sha256);
});

async function checkLibraries(t, count) {
  const f = await fixture(t);
  const { center } = f;
  if (count === 4) await center.configure({ parallelism: 4 });
  const root = await realpath(f.root);
  const { page, checkFit, button, errors, writes } = await openCenter(t, f);
  const op = { id: 'op-1', kind: 'core.installer.install', controller: new AbortController(),
    state: 'running', cancellable: true, progress: {}, createdAtMs: Date.now(), updatedAtMs: Date.now() };
  center.register(op);
  const bodies = (count === 4 ? [1, 2, 3, 4] : [1, 2, 3]).map(i => Buffer.alloc(MiB * i, i));
  const rows = bodies.map((buf, i) => ['maven', 'dev.fixture:lib' + i + ':1', buf.length,
    createHash('sha1').update(buf).digest('hex'), digest(buf)]);
  const work = resolve(root, 'work');
  await mkdir(work, { mode: 0o700 });
  let holding = true;
  const finished = new Set();
  const offsets = [128, 256, 1536, 3328].map(kib => kib * 1024);
  const job = prepareLoaderLibraries({
    managerRoot: root, work, job: root, spec: managedLoaderSpec('neoforge', '26.3'),
    signal: op.controller.signal, progress(p) { op.progress = p; },
    resolver: async () => [{ address: '93.184.216.34', family: 4 }],
    requestImpl: async (url, { signal }) => {
      const i = Number(/lib(\d)-1.jar$/.exec(url)[1]);
      const body = bodies[i];
      const stream = Readable.from((async function* () {
        const cut = offsets[i];
        yield body.subarray(0, cut);
        while (holding && !finished.has(i) && !signal.aborted) await sleep(20);
        yield body.subarray(cut);
      })());
      return { status: 200, headers: { 'content-length': String(body.length) }, stream };
    },
  }, rows).then(() => { op.state = 'succeeded'; }).finally(() => center.finish(op));
  job.catch(() => {});
  t.after(async () => { holding = false; op.controller.abort(); await job.catch(() => {}); });
  const bytes = offsets.slice(0, count).reduce((a, b) => a + b, 0);
  await waitFor(() => center.list()[0]?.libraries?.receivedBytes === bytes);
  await button('刷新').click();
  const row = page.getByRole('article');
  await row.getByText('并行下载 ' + count + ' 个依赖').waitFor();
  await row.getByText('已核对依赖 0 / ' + bodies.length).waitFor();
  assert.equal(await row.getByRole('progressbar', { name: '加载器依赖总进度' }).getAttribute('value'), String(bytes));
  const progress = i => row.getByRole('progressbar', { name: '依赖 ' + (i + 1) + ' 接收进度' });
  for (let i = 0; i < count; i++) {
    assert.equal(await progress(i).getAttribute('value'), String(offsets[i]));
    assert.equal(await progress(i).getAttribute('max'), String(bodies[i].length));
  }
  assert.doesNotMatch(await row.innerText(), /分段详情|整包|Mojang|https?:/);
  for (const [width, theme] of [[390, 'dark'], [320, 'light'], [1280, 'light']]) {
    await checkFit(width, theme);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.ok(await row.locator('.parallel-files li').evaluateAll(cells =>
      cells.every(cell => cell.scrollWidth <= cell.clientWidth + 1)));
  }
  if (count === 4) {
    const pause = row.getByRole('button', { name: '暂停', exact: true });
    await pause.focus();
    // One body finishes out of order. Do not re-number the remaining rows.
    finished.add(1);
    await row.getByText('并行下载 3 个依赖').waitFor();
    assert.equal(await progress(1).count(), 0);
    assert.equal(await progress(3).getAttribute('value'), String(offsets[3]));
    assert.equal(await pause.evaluate(el => document.activeElement === el), true);
    assert.equal(center.list()[0].libraries.verifiedBytes, bodies[1].length);
    assert.equal(center.list()[0].libraries.receivedBytes, bytes + bodies[1].length - offsets[1]);
  }
  holding = false;
  await job;
  await button('刷新').click();
  await row.getByText('已核对依赖 ' + bodies.length + ' / ' + bodies.length).waitFor();
  assert.equal(await row.getByRole('progressbar').count(), 0);
  assert.equal(center.list()[0].libraries.verifiedBytes, bodies.reduce((size, data) => size + data.length, 0));
  assert.deepEqual(errors, []);
  assert.equal(writes.length, 0);
  console.log('loader verified', center.list()[0].libraries.verifiedBytes);
}

test('loader libraries combine two streams, keep the primary file and settle at the verified total',
  { timeout: 30000 }, t => checkLibraries(t, 2));
test('four parallel libraries identify each file and retain focus after a completion',
  { timeout: 30000 }, t => checkLibraries(t, 4));
