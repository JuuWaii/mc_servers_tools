import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MANAGED_LOADER_MANIFEST, managedLoaderSpec } from '../runtime/managed-loader-spec.js';
import { LogLineFramer } from '../runtime/log-buffer.js';
import { SaveConfirmation, isSaveReady, saveFormatFor } from '../runtime/save-confirmation.js';

const vanilla = '[01:09:58] [Server thread/INFO]: ';
const loader = '[01:01:25] [Server thread/INFO] [minecraft/MinecraftServer]: ';
const done = 'Done (2.01s)! For help, type "help"';
const begin = 'System chat: Saving the game (this may take a moment!)';
const saved = 'System chat: Saved the game';
const barrier = proof => 'System chat: Unknown function ' + proof.commands.split('\n')[0].slice(9);

test('26.3 protocol requires a matching verified vanilla or managed loader release', () => {
  const gameVersion = '26.3';
  const instance = { mcVersion: gameVersion, core: 'vanilla' };
  const verified = { receipt: { provider: 'mojang', gameVersion } };
  assert.equal(saveFormatFor(instance, verified), 'vanilla');
  for (const changes of [{ mcVersion: '1.20.4' }, { core: 'paper' }, { loader: 'fabric' }]) {
    assert.equal(saveFormatFor({ ...instance, ...changes }, verified), null);
  }
  for (const [provider, loaderVersion] of [['forge', '66.1.8'], ['neoforge', '26.3.0.109']]) {
    const game = { ...instance, core: provider, loader: provider, loaderVersion };
    const receipt = { provider, gameVersion };
    assert.equal(saveFormatFor(game, { receipt, loader: {} }), 'loader');
    assert.equal(saveFormatFor(game, { receipt }), null);
    assert.equal(saveFormatFor(game, { receipt: { ...receipt, gameVersion: '26.2' }, loader: {} }), null);
    for (const changes of [{ core: 'paper' }, { loaderVersion: 'next' }, { loader: 'fabric' }]) {
      assert.equal(saveFormatFor({ ...game, ...changes }, { receipt, loader: {} }), null);
    }
  }
});

test('classic receipt format requires the sealed loader build, Java and instance identity', () => {
  for (const [provider, gameVersion, build, javaMajor] of [['forge', '1.20.1', '47.4.28', 17], ['neoforge', '1.21.1', '21.1.268', 21]]) {
    const game = { id: 'mine', mcVersion: gameVersion, core: provider, loader: provider, loaderVersion: build };
    const spec = managedLoaderSpec(provider, gameVersion, build);
    const receipt = { provider, gameVersion, instanceId: game.id,
      artifactPathRelative: MANAGED_LOADER_MANIFEST, artifactSourceUrl: spec.installerUrl };
    const proof = { receipt, loader: { javaMajor } };
    assert.equal(saveFormatFor(game, proof), 'classic-loader');
    for (const changes of [{loaderVersion: 'latest'}, {loaderVersion: undefined}, {loader: 'fabric'}, {id: 'other'}]) {
      assert.equal(saveFormatFor({ ...game, ...changes }, proof), null);
    }
    for (const changes of [{ provider: 'mojang' }, { gameVersion: '26.3' }, { artifactSourceUrl: '' }, { artifactPathRelative: 'unknown' }]) {
      assert.equal(saveFormatFor(game, { ...proof, receipt: { ...receipt, ...changes } }), null);
    }
    assert.equal(saveFormatFor(game, { receipt }), null);
    assert.equal(saveFormatFor(game, { receipt, loader: { javaMajor: 25 } }), null);
  }
});

test('1.20.1 and 1.21.1 saves accept only live unprefixed MinecraftServer confirmations after a fresh marker', () => {
  const format = 'classic-loader';
  const intro = begin.slice('System chat: '.length);
  const end = saved.slice('System chat: '.length);
  const classicMarker = proof => barrier(proof).slice('System chat: '.length);
  const dedicated = loader.replace('MinecraftServer', 'DedicatedServer');
  assert.ok(isSaveReady(format, dedicated + done));
  assert.ok(!isSaveReady(format, dedicated + '<Alex> ' + done));
  const progress = ['ThreadedAnvilChunkStorage (world): All chunks are saved',
    'ThreadedAnvilChunkStorage (DIM-1): All chunks are saved', 'ThreadedAnvilChunkStorage: All dimensions are saved'];
  for (const [success, messages] of [
    [true, [null, intro, ...progress, end]], [true, [null, intro, end]],
    [false, [classicMarker(new SaveConfirmation(format)), intro, end]],
    [false, [null, intro, '<Alex> ' + end]], [false, [null, begin, saved]],
    [false, [null, end, intro, end]], [false, [null, intro, 'Failed to save level', end]],
    [false, [null, intro, end + ' ']], [false, [null, intro, 'Unknown function mc001:other', end]],
    [false, [null, intro, 'ThreadedAnvilChunkStorage: All dimensions are saved']],
  ]) {
    const proof = new SaveConfirmation(format);
    const framer = new LogLineFramer();
    for (const byte of Buffer.from(messages.map(msg => loader + (msg ?? classicMarker(proof))).join('\r\n') + '\r\n')) {
      for (const line of framer.read(Buffer.from([byte]))) proof.observe(line);
    }
    assert.equal(proof.confirmed, success);
    if (success) assert.equal(proof.receipt, loader + end);
  }
  for (const [formatName, prefix, discard, truncated] of [
    ['loader', loader, false, false], [format, dedicated, false, false],
    [format, loader, true, false], [format, loader, false, true],
  ]) {
    const proof = new SaveConfirmation(formatName, discard);
    for (const msg of [classicMarker(proof), intro, end]) proof.observe({ text: prefix + msg, truncated: msg === end && truncated });
    assert.equal(proof.confirmed, false);
  }
});

for (const [format, prefix, other] of [['vanilla', vanilla, loader], ['loader', loader, vanilla]]) {
  test(format + ' readiness and receipts require complete version-specific lines across arbitrary byte chunks', () => {
    assert.ok(isSaveReady(format, prefix + done));
    assert.ok(!isSaveReady(format, other + done));
    assert.ok(!isSaveReady(format, prefix + '<Player> ' + done));
    assert.ok(!isSaveReady(format, prefix.replace('/INFO', '/WARN') + done));
    const proof = new SaveConfirmation(format);
    const framer = new LogLineFramer();
    const feed = chunk => framer.read(chunk).forEach(line => proof.observe(line));
    const lines = [barrier(proof), begin, saved].map(text => prefix + text).join('\r\n');
    for (const byte of Buffer.from(lines)) feed(Buffer.from([byte]));
    assert.equal(proof.confirmed, false);
    feed('\r\n');
    assert.equal(proof.confirmed, true);
    feed(prefix.replace('/INFO', '/ERROR') + 'Failed to save chunk 1\n');
    assert.equal(proof.confirmed, false);
    assert.equal(proof.failed, true);
  });

  test(format + ' rejects stale markers, wrong logger, broken lines, failed saves and out-of-order receipts', () => {
    for (const scenario of [
      [begin, saved], [barrier(new SaveConfirmation(format)), begin, saved],
      [null, saved], [null, begin], [null, begin, begin, saved],
      [null, 'System chat: Saving failed', begin, saved],
      [null, begin, 'Failed to save level', saved],
      [null, begin, '<Player> ' + saved], [null, begin, saved + ' '],
      [null, begin, 'System chat: Saved the', ' game'],
      [null, begin, 'System chat: Unknown function other:request', saved],
    ]) {
      const proof = new SaveConfirmation(format);
      for (const msg of scenario) proof.observe({ text: prefix + (msg ?? barrier(proof)) });
      assert.equal(proof.confirmed, false, JSON.stringify(scenario));
    }
    for (const wrong of [other, prefix.replace('Server thread', 'Worker'), '[plugin] ', loader.replace('minecraft/', 'plugin/'), '']) {
      for (let index = 0; index < 3; index++) {
        const proof = new SaveConfirmation(format);
        [barrier(proof), begin, saved].forEach((msg, i) => proof.observe({ text: (i === index ? wrong : prefix) + msg }));
        assert.equal(proof.confirmed, false);
      }
    }
    for (let index = 0; index < 3; index++) {
      const proof = new SaveConfirmation(format);
      [barrier(proof), begin, saved].forEach((msg, i) => proof.observe({ text: prefix + msg, truncated: i === index }));
      assert.equal(proof.confirmed, false);
    }
  });
}
