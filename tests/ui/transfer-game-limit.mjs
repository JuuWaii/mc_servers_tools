// Built web UI, real authenticated transfer routes and isolated synthetic child
// processes. No installed game, JVM, public download or personal profile needed.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadConfig } from '../../backend/core/config.js';
import { ProcessManager } from '../../backend/runtime/process-manager.js';
import { createApp } from '../../backend/server/app.js';
import { EventBus } from '../../backend/server/events.js';
import { TransferCenter } from '../../backend/sources/transfer-center.mjs';

assert.ok(process.argv[2], 'node tests/ui/transfer-game-limit.mjs PLAYWRIGHT_PROJECT');
const { chromium } = createRequire(resolve(process.argv[2], 'package.json'))('playwright-core');
const root = await mkdtemp(join(tmpdir(), 'blockisle-game-limit-'));
const token = randomBytes(32).toString('hex');
let browser, server, child, exited;
try {
  const transfers = new TransferCenter(root);
  await transfers.initialize();
  const processManager = new ProcessManager({ dataDir: root, onGameActivity: active => transfers.setGameActive(active) });
  const app = createApp({
    config: loadConfig({ MC001_DATA_DIR: root, MC001_PORT: '0' }),
    bus: new EventBus({ bufferSize: 10 }),
    services: { operations: { transfers }, processManager, instanceService: { list: () => ({ items: [], nextCursor: null }) } },
    tokenStore: {
      verify: value => value === 'Bearer ' + token
        ? { scopes: ['admin', 'read', 'operate'], instanceIds: null, sessionId: 'fixture' } : null,
      hasScope: (session, scope) => session.scopes.includes(scope),
    },
  });
  assert.ok(app.hasStatic, 'Build frontend first');
  server = app.server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch({
    executablePath: process.env.MC001_TEST_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true, env: { HOME: root, TMPDIR: root, PATH: process.env.PATH },
    args: ['--disable-sync', '--disable-background-networking', '--no-first-run'],
  });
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
  const field = name => page.getByRole('combobox', { name, exact: true });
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
  await checkFit(1024, 'light');
  await field('普通限速').selectOption('2048');
  await cap('2 MiB/s');
  await field('开服限速').selectOption('custom');
  const input = page.getByLabel('自定义开服限速');
  await input.fill('1.5');
  await checkFit(320, 'dark');
  await page.keyboard.press('Enter');
  await page.getByText('当前后台没有正在运行的服务器').waitFor();
  assert.equal(await field('开服限速').inputValue(), '1536');
  assert.ok(await field('开服限速').evaluate(el => el === document.activeElement));

  child = spawn(process.execPath, ['-e', "process.stdin.once('data', () => process.exit(1))"],
    { cwd: root, env: { HOME: root }, stdio: ['pipe', 'ignore', 'ignore'] });
  processManager.watchGameProcess(child);
  exited = once(child, 'exit');
  await once(child, 'spawn');
  // Existing page refresh cadence must surface the switch without a write.
  await cap('1536 KiB/s');
  await checkFit(375, 'dark');
  await button('时段限速 · 关闭').click();
  const editor = page.getByRole('form', { name: '每日限速时段' });
  assert.ok((await editor.innerText()).includes(serverZone));
  const begin = editor.getByLabel('开始', { exact: true });
  const end = editor.getByLabel('结束', { exact: true });
  await begin.fill('21:00');
  await end.fill('21:00');
  assert.ok(await button('保存时段').isDisabled());
  await end.fill('07:30');
  await editor.getByText(/至次日 07:30/).waitFor();
  for (const [width, scheme] of [[320, 'light'], [390, 'dark'], [768, 'light'], [1280, 'dark']]) {
    await checkFit(width, scheme);
  }
  // Leave a one-minute gap half a day away. The test never changes the
  // machine's clock or depends on the browser and host sharing a time zone.
  const clock = new Date();
  const minutes = clock.getHours() * 60 + clock.getMinutes() + 720;
  const hhmm = minute => String(Math.floor(minute / 60) % 24).padStart(2, '0') + ':' +
    String(minute % 60).padStart(2, '0');
  await begin.fill(hhmm(minutes));
  await end.fill(hhmm(minutes - 1));
  await editor.getByLabel('合计上限', { exact: true }).fill('1');
  await button('保存时段').click();
  await cap('1 MiB/s');
  await checkFit(320, 'light');
  await button('时段限速 · 时段内').click();
  await editor.getByLabel('合计上限', { exact: true }).fill('2');
  await button('保存时段').click();
  await cap('1536 KiB/s');
  await field('普通限速').selectOption('512');
  await page.getByText(/普通限速更低或相同/).waitFor();
  await cap('512 KiB/s');
  await field('普通限速').selectOption('0');
  await cap('1536 KiB/s');
  child.stdin.end('exit');
  await exited;
  await button('刷新').click();
  await cap('2 MiB/s');
  await button('时段限速 · 时段内').click();
  await button('关闭时段限速').click();
  await cap('不限速');
  await field('开服限速').selectOption('0');
  await page.getByText('开服限速已关闭').waitFor();
  assert.deepEqual(writes, Array.from({ length: 8 }, () => ['PUT', '/api/v1/transfers/preferences']));
  assert.deepEqual(errors, []);
  console.log('PASS: keyboard, live cap, stricter normal cap, abnormal exit, daily window, cross-zone display, disabled, eight explicit writes');
} finally {
  if (child?.pid && child.exitCode === null && child.signalCode === null) child.kill();
  if (exited) await exited;
  await browser?.close();
  if (server?.listening) await new Promise(resolve => server.close(resolve));
  await rm(root, { recursive: true, force: true });
}
