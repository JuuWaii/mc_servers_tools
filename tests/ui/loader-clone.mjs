// Test-only. Drive a fresh browser against the isolated daemon. Only the
// dialog is captured. The session token and the full page are never logged.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';

export async function submitClone({ port, id, token, name, sourcePort, spec, tools, output, attempt, stage }) {
  const { chromium } = createRequire(path.resolve(tools, 'package.json'))('playwright-core');
  const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    args: ['--no-first-run', '--disable-sync', '--disable-background-networking'] });
  const narrow = spec.source === 'forge';
  const width = narrow ? 354 : 1120;
  const base = 'http://127.0.0.1:' + port;
  const clonePath = '/api/v1/instances/' + id + '/clone';
  try {
    const page = await browser.newPage({ viewport: { width, height: 850 }, locale: 'zh-CN', colorScheme: narrow ? 'dark' : 'light' });
    page.setDefaultTimeout(20000);
    const button = text => page.getByRole('button', { name: text, exact: true });
    const login = async () => {
      await button('会话令牌').click();
      await page.getByLabel('会话令牌', { exact: true }).fill(token);
      await button('使用此令牌').click();
    };
    const errors = [];
    let requests = 0;
    let recovered = false;
    page.on('pageerror', error => errors.push(error.name));
    await page.route('**/*', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== base) { errors.push('external'); return route.abort(); }
      if (url.pathname === clonePath && request.method() === 'POST') {
        requests++;
        // Lose only the acknowledgement. Refresh must recover this exact job.
        const body = request.postDataJSON();
        if (body.name !== name || body.copyWorld !== false || body.port !== null || requests !== 1) {
          errors.push('unexpected clone input'); return route.abort();
        }
        attempt.id = body.attemptId;
        const accepted = await route.fetch({ maxRedirects: 0 });
        if (accepted.status() !== 202) errors.push('unexpected HTTP ' + accepted.status());
        return route.abort();
      }
      if (url.pathname === clonePath && request.method() === 'GET' && attempt.id &&
          url.searchParams.get('attemptId') === attempt.id) recovered = true;
      return route.continue();
    });
    stage('open clone dialog');
    await page.goto(base + '/app/#/instance/' + id + '/overview');
    await login();
    await button('克隆实例').press('Enter');
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('region', { name: '副本内容' }).waitFor();
    assert.equal(await dialog.getByRole('checkbox').count(), 0);
    const content = await dialog.innerText();
    for (const value of [spec.build, 'Java ' + spec.javaMajor, '仅生成新世界', '手动放入的模组']) assert.ok(content.includes(value));
    await dialog.getByLabel('新实例名称').fill(name);
    const input = dialog.getByLabel('新游戏端口');
    await input.fill(String(sourcePort));
    assert.ok(await button('开始克隆').isDisabled());
    await input.clear();
    const viewport = await dialog.evaluate(el => [document.documentElement.scrollWidth - innerWidth, el.scrollWidth - el.clientWidth]);
    assert.ok(viewport.every(delta => delta <= 1));
    if (output) {
      const dir = path.resolve(output);
      fs.mkdirSync(dir, { mode: 0o700, recursive: false });
      await dialog.screenshot({ path: path.join(dir, 'dialog.png'), animations: 'disabled' });
    }
    stage('recover lost clone response');
    const lost = page.waitForEvent('requestfailed', req => new URL(req.url()).pathname === clonePath && req.method() === 'POST');
    await button('开始克隆').press('Enter');
    await lost;
    assert.deepEqual(errors, []);
    assert.match(attempt.id, /^[a-f0-9-]{36}$/);
    await page.reload();
    await login();
    await button('查看克隆').press('Enter');
    const status = dialog.getByRole('status');
    const opened = button('打开新实例');
    await opened.or(dialog.getByText(/克隆失败|克隆已取消|请先核对|已变化|无法克隆|不完整|不安全/))
      .first().waitFor({ timeout: 60000 });
    if (!await opened.isVisible()) throw Error('Clone status: ' + (await status.first().innerText()).slice(0, 160));
    assert.equal(requests, 1);
    assert.ok(recovered);
    await button('打开新实例').press('Enter');
    await page.getByRole('heading', { name, exact: true }).waitFor();
    const route = new URL(page.url()).hash;
    const target = route.match(/^#\/instance\/([0-9a-f-]{36})\/overview\/prepare$/)?.[1];
    assert.ok(target && target !== id);
    assert.deepEqual(errors, []);
    return { target, width, requests, recovered, viewport };
  } finally {
    await browser.close();
  }
}
