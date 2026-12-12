// Run after building frontend. Uses a temporary production daemon, no JVM or external requests.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { reserveLoopbackPort } from '../../backend/runtime/isolation.js';
import { parseJavaProperties } from '../../backend/runtime/java-properties.js';

assert.equal(process.argv.length, 4, 'node tests/ui/config-editor.mjs PLAYWRIGHT_PROJECT EVIDENCE_DIR');
const { chromium } = createRequire(path.resolve(process.argv[2], 'package.json'))('playwright-core');
const out = path.resolve(process.argv[3]);
fs.mkdirSync(out, { recursive: true, mode: 0o700 });
const profile = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-config-editor-')));
const token = randomBytes(32).toString('hex');
const secret = randomBytes(30).toString('hex');
const main = fileURLToPath(new URL('../../backend/server/main.js', import.meta.url));
const daemon = spawn(process.execPath, [main], {
  cwd: profile, stdio: 'ignore',
  env: { PATH: process.env.PATH, HOME: profile, MC001_PORT: '0', MC001_DATA_DIR: profile, MC001_TOKEN: token },
});
const closed = once(daemon, 'exit');
const results = { scans: [], checks: [], pageErrors: 0, cleanup: false };
let origin;
let browser;
let page;
try {
  for (let i = 0; i < 150 && !origin; i++) {
    assert.equal(daemon.exitCode, null);
    await delay(80);
    try {
      const identity = JSON.parse(fs.readFileSync(path.join(profile, 'daemon.json'), 'utf8'));
      if (identity.pid === daemon.pid && identity.port) origin = 'http://127.0.0.1:' + identity.port;
    } catch { /* Wait until the daemon has published its identity. */ }
  }
  assert.ok(origin);
  async function create(name) {
    const response = await fetch(origin + '/api/v1/instances', {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ name, core: 'paper', mcVersion: '1.21.4' }),
    });
    assert.equal(response.status, 201);
    const { instance } = await response.json();
    const root = fs.realpathSync(instance.isolation.rootDir);
    assert.ok(root.startsWith(profile + '/'));
    fs.mkdirSync(path.join(root, 'config', '空目录'));
    fs.writeFileSync(path.join(root, 'config', 'app.json'),
      JSON.stringify({ token: secret, message: name, send: true }, null, 2).replaceAll('\n', '\r\n') + '\r\n');
    fs.writeFileSync(path.join(root, 'config', 'other.json'), '{"test":true}');
    fs.writeFileSync(path.join(root, 'config', 'extremely-long-file-name-for-the-configuration-list-and-the-title.json'), '{}');
    return { ...instance, root, file: path.join(root, 'config', 'app.json'), props: path.join(root, 'server.properties') };
  }
  const a = await create('云泽生存服');
  const b = await create('青川测试服');
  const read = filename => fs.readFileSync(filename, 'utf8');
  const properties = instance => parseJavaProperties(read(instance.props));
  fs.appendFileSync(a.props, '\n# preserve\nmotd=hello\ngamemode=survival\ndifficulty=easy\nmax-players=20\nrcon.password=' + secret + '\nexample.very.long.extension.' + 'x'.repeat(90) + '=' + 'x'.repeat(700) + '\n');
  fs.writeFileSync(b.props, read(b.props).replace(/^online-mode=true\n/m, ''));
  browser = await chromium.launch({
    executablePath: process.env.MC001_CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true, args: ['--disable-sync', '--disable-background-networking', '--no-first-run'],
  });
  page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1024, height: 820 } });
  page.setDefaultTimeout(6000);
  page.on('pageerror', () => { results.pageErrors++; });
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const url = (instance, tab) => origin + '/app/#/instance/' + instance.id + '/' + tab;
  const button = (name, root = page) => root.getByRole('button', { name, exact: true });
  const tab = name => page.getByRole('tab', { name, exact: true }).click();
  const file = name => page.getByTitle(name, { exact: true }).click();
  const editor = page.getByRole('textbox', { name: '编辑 config/app.json' });
  const props = page.getByRole('region', { name: '服务器属性编辑器' });
  const motd = props.getByRole('textbox', { name: /motd/ });
  const search = props.getByLabel('搜索属性');
  const mode = props.getByRole('combobox', { name: /正版验证.*online-mode/ });
  const patch = () => page.waitForResponse(r => r.request().method() === 'PATCH' && r.url().endsWith('/server-properties'));
  const write = () => page.waitForResponse(r => r.request().method() === 'PUT' && r.url().includes('/config?'));
  const scan = async (name, width, theme) => {
    const toast = button('关闭提示');
    if (await toast.isVisible()) await toast.click();
    await page.setViewportSize({ width, height: width < 600 ? 844 : 900 });
    await page.emulateMedia({ colorScheme: theme });
    await page.waitForFunction(theme => document.documentElement.dataset.theme === theme, theme);
    await page.evaluate(() => document.fonts.ready);
    await delay(120);
    const metrics = await page.evaluate(() => {
      const visible = node => !!node.getClientRects().length;
      const clipped = [...document.querySelectorAll('main button, main input, main select, main textarea')]
        .filter(visible).filter(node => node.getBoundingClientRect().right > innerWidth + 1 || node.getBoundingClientRect().left < -1);
      const overflow = [...document.querySelectorAll('main, main section, main fieldset, main form, main aside, [role=tabpanel]')]
        .filter(visible).filter(node => node.scrollWidth > node.clientWidth + 1);
      return { width: innerWidth, page: document.documentElement.scrollWidth, clipped: clipped.length,
        overflow: overflow.map(node => node.className), editorWidth: document.querySelector('.config-source')?.clientWidth };
    });
    results.scans.push({ name, theme, ...metrics });
    assert.equal((await page.content()).includes(secret), false);
    await page.screenshot({ path: path.join(out, name + '.png'), animations: 'disabled' });
    assert.equal(metrics.width, metrics.page);
    assert.equal(metrics.clipped, 0);
    assert.deepEqual(metrics.overflow, []);
    if (metrics.editorWidth && width <= 390) assert.ok(metrics.editorWidth >= width - 60);
  };

  await page.goto(url(a, 'config'));
  await button('会话令牌').click();
  await page.getByLabel('会话令牌', { exact: true }).fill(token);
  await button('使用此令牌').click();
  await file('config');
  await file('空目录');
  await page.getByText('此目录没有可见文件或子目录。').waitFor();
  await button('上级目录').click();
  await file('app.json');
  const original = await editor.inputValue();
  assert.ok(original.includes('***REDACTED***') && !original.includes(secret));
  await scan('file-mobile', 390, 'light');
  const edit = original.replace(a.name, 'local-draft-A');
  await editor.fill(edit);
  await button('文件列表').click();
  await scan('list-mobile', 360, 'dark');
  await file('other.json');
  assert.equal((await page.getByLabel('编辑 config/other.json').inputValue()).includes('local-draft-A'), false);
  await button('文件列表').click();
  await file('app.json');
  assert.equal(await editor.inputValue(), edit);
  await scan('file-desktop', 1024, 'dark');
  await button('上级目录').click();
  await button('config/app.json').click();
  assert.equal(await editor.inputValue(), edit);
  await tab('任务');
  await page.locator('#panel-tasks').waitFor();
  await page.goBack();
  assert.equal(await editor.inputValue(), edit);
  await page.goto(url(b, 'config'));
  await file('config');
  await file('app.json');
  assert.ok((await editor.inputValue()).includes(b.name));
  await page.goBack();
  assert.equal(await editor.inputValue(), edit);
  assert.equal(JSON.parse(read(a.file)).message, a.name);
  results.checks.push('file, directory, tab, back, instance isolation');
  const saved = write();
  await editor.press('Control+s');
  assert.equal((await saved).status(), 200);
  await page.getByText(/需要重启实例/).waitFor();
  assert.equal(JSON.parse(read(a.file)).message, 'local-draft-A');
  assert.ok(JSON.parse(read(a.file)).token === secret);
  assert.ok(read(a.file).endsWith('\r\n') && !read(a.file).replaceAll('\r\n', '').includes('\n'));
  const conflicting = edit.replace('local-draft-A', 'uncommitted-draft');
  await editor.fill(conflicting);
  fs.writeFileSync(a.file, read(a.file).replace('local-draft-A', 'external'));
  const stale = write();
  await button('保存配置').click();
  assert.equal((await stale).status(), 412);
  await page.getByText(/磁盘文件已变化/).waitFor();
  assert.equal(await editor.inputValue(), conflicting);
  assert.equal(JSON.parse(read(a.file)).message, 'external');
  await scan('file-conflict', 1024, 'light');
  await button('放弃改动').click();
  await page.keyboard.press('Escape');
  assert.equal(await editor.inputValue(), conflicting);
  await button('放弃改动').click();
  await button('放弃并重新读取').click();
  await page.waitForFunction(() => document.querySelector('.config-source')?.value.includes('external'));
  results.checks.push('keyboard save, redaction, CRLF, 412, cancel and discard');
  await tab('服务器属性');
  await motd.waitFor();
  await scan('properties-desktop', 1024, 'light');
  await motd.fill('pending-announcement');
  await tab('概览');
  await tab('服务器属性');
  assert.equal(await motd.inputValue(), 'pending-announcement');
  assert.equal(properties(a).get('motd'), 'hello');
  await button('实例概览').click();
  await page.locator('.fleet').waitFor();
  await page.goBack();
  assert.equal(await motd.inputValue(), 'pending-announcement');
  await scan('properties-mobile', 390, 'dark');
  await search.fill('example.very');
  await props.getByRole('textbox', { name: /example.very/ }).waitFor();
  await scan('properties-long-value', 360, 'dark');
  await search.fill('人数');
  await props.getByRole('textbox', { name: /max-players/ }).fill('37');
  await search.fill('正版验证');
  assert.equal(await mode.inputValue(), 'true');
  await mode.selectOption('false');
  await search.fill('');
  await button('已改 3').click();
  await page.locator('.properties-controls').evaluate(el => el.scrollIntoView({ block: 'start' }));
  await scan('properties-changes', 360, 'light');
  assert.ok(await props.getByLabel('实例端口').isDisabled());
  await page.goto(url(b, 'properties'));
  await search.fill('online-mode');
  await props.getByText(/未写入文件.*游戏默认值 true/).waitFor();
  assert.equal(await mode.count(), 0);
  await button('添加 online-mode').click();
  assert.equal(await mode.inputValue(), 'true');
  assert.equal(properties(b).get('online-mode'), undefined);
  await mode.selectOption('false');
  await search.fill('');
  for (const key of ['gamemode', 'difficulty', 'max-players']) await button('添加 ' + key).click();
  await props.getByRole('combobox', { name: /gamemode/ }).selectOption('creative');
  await props.getByRole('combobox', { name: /difficulty/ }).selectOption('normal');
  await props.getByRole('textbox', { name: /max-players/ }).fill('18');
  await page.setViewportSize({ width: 1024, height: 900 });
  await page.locator('.properties-heading').evaluate(el => el.scrollIntoView({ block: 'start' }));
  await scan('properties-additions', 1024, 'dark');
  const send = patch();
  await button('保存服务器属性').click();
  assert.equal((await send).status(), 200);
  await props.getByText('已保存。下次启动时生效。').waitFor();
  for (const [key, value] of Object.entries({ gamemode: 'creative', difficulty: 'normal', 'max-players': '18', 'online-mode': 'false' })) {
    assert.equal(properties(b).get(key), value);
  }
  await page.goto(url(a, 'properties'));
  assert.equal(await motd.inputValue(), 'pending-announcement');
  assert.equal(properties(a).get('online-mode'), 'true');
  results.checks.push('properties across tabs, home, back and instances, filters, four explicit additions');
  fs.appendFileSync(a.props, '# external\n');
  const rejected = patch();
  await button('保存服务器属性').click();
  assert.equal((await rejected).status(), 412);
  await page.getByText(/文件或端口已变化/).waitFor();
  assert.equal(await motd.inputValue(), 'pending-announcement');
  assert.equal(properties(a).get('motd'), 'hello');
  assert.ok(read(a.props).includes(secret));
  await props.getByText('查看并复制未保存的改动').click();
  await props.getByText('motd=pending-announcement', { exact: true }).waitFor();
  await scan('properties-conflict', 390, 'light');
  await button('放弃改动').click();
  await button('放弃并重新读取').click();
  assert.equal(await motd.inputValue(), 'hello');
  await page.setViewportSize({ width: 1024, height: 840 });
  const port = props.getByLabel('实例端口');
  const target = await reserveLoopbackPort();
  await target.release();
  await port.fill('65536');
  assert.ok(await button('保存端口').isDisabled());
  await port.fill(String(target.port));
  await tab('任务');
  await tab('服务器属性');
  assert.equal(await port.inputValue(), String(target.port));
  const changed = patch();
  await button('保存端口').click();
  assert.equal((await changed).status(), 200);
  await props.getByText(new RegExp('服务器端口已更改为 ' + target.port)).waitFor();
  await page.locator('.instance-header').getByText('端口 ' + target.port, { exact: true }).waitFor();
  await page.getByRole('navigation', { name: '最近使用' }).getByRole('button', { name: new RegExp(a.name + '.*' + target.port) }).waitFor();
  assert.equal(properties(a).get('server-port'), String(target.port));
  assert.equal(properties(b).get('server-port'), String(b.port));
  assert.ok(await page.evaluate(() => !/local-draft-A|uncommitted-draft|pending-announcement/.test(JSON.stringify([localStorage, sessionStorage]))));
  assert.equal(results.pageErrors, 0);
  results.checks.push('property conflict, port validation and isolated save, no persistent drafts');
} catch (error) {
  if (page && !page.isClosed() && !(await page.content()).includes(secret)) {
    await page.screenshot({ path: path.join(out, 'failure.png') }).catch(() => {});
  }
  console.error(error.message.replaceAll(token, '[filtered]').replaceAll(secret, '[filtered]').slice(0, 450), error.stack?.split('\n').find(line => line.includes('config-editor.mjs:')));
  process.exitCode = 1;
} finally {
  await browser?.close();
  if (daemon.exitCode === null && daemon.signalCode === null) daemon.kill('SIGTERM');
  const exit = await Promise.race([closed, delay(22000, null, { ref: false })]);
  if (exit?.[0] === 0 && !(origin && await fetch(origin + '/api/v1/meta', { signal: AbortSignal.timeout(500) }).then(() => true, () => false))) {
    fs.rmSync(profile, { recursive: true, force: true });
    results.cleanup = true;
  } else {
    console.error('Check isolated daemon before removing', profile);
    process.exitCode = 1;
  }
  fs.writeFileSync(path.join(out, 'journey.json'), JSON.stringify(results, null, 2));
  console.log(results.checks, 'cleanup', results.cleanup);
}
