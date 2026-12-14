// End-to-end retry feedback. Actual loopback sockets return 429 and 503.
// The UI reads the authenticated download API. No external requests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { loadConfig } from '../../backend/core/config.js';
import { createApp } from '../../backend/server/app.js';
import { EventBus } from '../../backend/server/events.js';
import { fixture, waitFor, digest, MiB } from '../sources/transfer-fixture.mjs';

assert.ok(process.argv[2], 'node tests/ui/transfer-retry.mjs PLAYWRIGHT_PROJECT');
const { chromium } = createRequire(resolve(process.argv[2], 'package.json'))('playwright-core');

test('two waiting sources, one healthy file, pause, resume and automatic retries', { timeout: 40000 }, async t => {
  const requests = [];
  const f = await fixture(t, { size: 2 * MiB, policy(index) {
    requests.push(performance.now());
    return index < 2 ? { status: index ? 503 : 429, after: '10' } : {};
  } });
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
  function download(kind) {
    const job = f.task(transfers, kind, null);
    job.op.createdAtMs = job.op.updatedAtMs = Date.now();
    job.done = job.start().then(async () => {
      assert.equal(digest(await readFile(job.dest)), f.sha256);
      job.op.state = 'succeeded';
    }).finally(() => transfers.finish(job.op));
    job.done.catch(() => {});
    pending.push(job);
    return job;
  }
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
