import test from 'node:test';
import assert from 'node:assert/strict';
import {
  maskText, unmaskText, translateProtected, findProtectedSpans,
} from '../../backend/ai/src/tokens.js';

// Deterministic translator: replaces CJK prose only; sentinels survive.
const translateCJK = (text) => text.replace(/[\u4e00-\u9fff]/g, '译');

test('placeholders and braces survive translation', async () => {
  const source = '服务器 %s 已启动，玩家 %1$s 完成 {0}/{count}，坐标 ${x} {{y}} %%';
  const result = await translateProtected(source, translateCJK);
  assert.equal(result.ok, true, result.reason);
  for (const token of ['%s', '%1$s', '{0}', '{count}', '${x}', '{{y}}', '%%']) {
    assert.ok(result.text.includes(token), `missing ${token} in ${result.text}`);
  }
  assert.notEqual(result.text, source, 'prose should be translated');
});

test('Minecraft color codes and MiniMessage tags survive', async () => {
  const source = '§a绿色 &c红色 <red>警告</red> <gradient:red:blue>渐变</gradient>';
  const result = await translateProtected(source, translateCJK);
  assert.equal(result.ok, true, result.reason);
  for (const token of ['§a', '&c', '<red>', '</red>', '<gradient:red:blue>', '</gradient>']) {
    assert.ok(result.text.includes(token), `missing ${token}`);
  }
});

test('commands keep the command and arguments verbatim', async () => {
  const source = '/give @p minecraft:diamond 1 获得了奖励';
  const result = await translateProtected(source, translateCJK);
  assert.equal(result.ok, true, result.reason);
  assert.ok(result.text.startsWith('/give @p minecraft:diamond 1'), result.text);
  assert.ok(!result.text.includes('获得'), 'CJK prose translated');
});

test('regex is protected as one token and never translated', async () => {
  const source = '/^[a-z0-9_]+$/g';
  const result = await translateProtected(source, translateCJK);
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.text, source);
});

test('paths are preserved', async () => {
  const source = '把 /home/fixture/mc/world/region/r.0.0.mca 与 ./server.properties 加入备份';
  const result = await translateProtected(source, translateCJK);
  assert.equal(result.ok, true, result.reason);
  assert.ok(result.text.includes('/home/fixture/mc/world/region/r.0.0.mca'));
  assert.ok(result.text.includes('./server.properties'));
});

test('all-protected text is skipped without a model call', async () => {
  let calls = 0;
  const result = await translateProtected('§a§l§r', async () => { calls++; return 'x'; });
  assert.equal(result.ok, true);
  assert.equal(calls, 0);
});

test('fail-closed: a dropped sentinel rejects the translation', async () => {
  const source = '你好 %s 世界';
  const result = await translateProtected(source, (text) => text.replace(/⟦T\d+⟧/, ''));
  assert.equal(result.ok, false);
  assert.match(result.reason, /sentinel-missing/);
});

test('fail-closed: a duplicated sentinel rejects the translation', async () => {
  const source = '你好 %s 世界';
  const result = await translateProtected(source, (text) => `${text} ⟦T0⟧`);
  assert.equal(result.ok, false);
  assert.match(result.reason, /sentinel-duplicated/);
});

test('unmask restores exact original tokens and rejects out-of-range', () => {
  const { masked, tokens } = maskText('版本 %s 已就绪 §aOK');
  assert.ok(masked.includes('⟦T0⟧'));
  const good = unmaskText('版本 ⟦T0⟧ 已就绪 ⟦T1⟧OK', tokens);
  assert.equal(good.ok, true);
  assert.equal(good.text, '版本 %s 已就绪 §aOK');
  const bad = unmaskText('版本 ⟦T7⟧ 已就绪', tokens);
  assert.equal(bad.ok, false);
});

test('protected span kinds are classified without guessing keys', () => {
  const { spans } = findProtectedSpans('保存到 ./a/b.txt 并使用 /op Steve，颜色 §c');
  const kinds = spans.map((s) => s.kind);
  assert.ok(kinds.includes('path'), JSON.stringify(spans));
  assert.ok(kinds.includes('command'), JSON.stringify(spans));
  assert.ok(kinds.includes('color'), JSON.stringify(spans));
});
