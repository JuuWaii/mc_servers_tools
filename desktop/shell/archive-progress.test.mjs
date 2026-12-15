// Run the shell's actual URLSession delegate and file publisher on loopback.
// The AppKit fixture never orders its window on screen. No WebView, daemon,
// user archive or debug bridge is involved.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const swift = String.raw`
private let instance = "11111111-1111-4111-8111-111111111111"
private let backup = "22222222-2222-4222-8222-222222222222"
private let version = String(repeating: "a", count: 64)

// Exercise the exact final arbitration with deterministic interrupts, not
// timing assumptions about fsync or how many writes a fast volume can finish.
private extension NativeArchiveDownload {
    func saveWithInterrupt(_ source: URL, at point: String) throws {
        try destination.save(source, length: -1, cancelled: isCancelled, writing: { copied, size in
            self.writing(copied, size)
            let value = self.progress
            precondition(value.phase == .writing && value.written == copied && value.received == size)
            precondition(value.fraction == nil && value.detail.contains("写入"))
            if point == "copy" && copied > 0 && copied < size { self.cancel() }
        }, commit: { publish in
            if point == "before" { self.cancel() }
            try self.commit {
                try publish()
                if point == "after" { self.cancel() }
            }
        })
    }
}

@main
private enum Check {
    @MainActor static func main() async throws {
        let args = CommandLine.arguments
        let root = URL(fileURLWithPath: args[1], isDirectory: true)
        let mode = args[2]
        let request = URLRequest(url: URL(string: args[3] + "/" + mode)!)
        let path = root.appendingPathComponent(mode)
        let action = mode == "kit" ? "saveClientKit" :
            ["known", "large", "corrupt", "changed"].contains(mode) ? "saveClientPack" : "saveBackupArchive"
        let ids = action == "saveBackupArchive" ? ["instanceId": instance, "backupId": backup] :
            ["instanceId": instance, "versionId": version]
        let archive = ArchiveExport(action: action, body: ids)!
        let destination = try ExportDestination(path)
        let (replies, reply) = AsyncStream<[String: String]>.makeStream()
        let download = NativeArchiveDownload(request: request, archive: archive, destination: destination) { result in
            reply.yield(result)
            reply.finish()
        }
        if mode == "accessory" {
            NSApplication.shared.setActivationPolicy(.prohibited)
            let host = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 680, height: 460),
                                styleMask: [.titled, .resizable], backing: .buffered, defer: true)
            let page = host.contentView
            let bar = ArchiveProgressAccessory()
            bar.attach(to: host, name: archive.displayName, download: download)
            precondition(host.titlebarAccessoryViewControllers.first === bar && host.contentView === page)
            let button = bar.view.subviews.compactMap { $0 as? NSButton }.first!
            let indicator = bar.view.subviews.compactMap { $0 as? NSProgressIndicator }.first!
            let label = bar.view.subviews.compactMap { $0 as? NSTextField }.first!
            for appearance in [NSAppearance.Name.aqua, .darkAqua] {
                host.appearance = NSAppearance(named: appearance)
                bar.render(ArchiveProgress(received: 123))
                precondition(indicator.isIndeterminate && label.stringValue.contains("世界备份"))
                bar.render(ArchiveProgress(received: 200, total: 400))
                precondition(indicator.doubleValue == 0.5 && label.stringValue.contains("50%"))
                bar.render(ArchiveProgress(phase: .writing, received: 400, total: 400, written: 100))
                bar.view.layoutSubtreeIfNeeded()
                precondition(!indicator.isIndeterminate && indicator.doubleValue == 0.25)
                precondition(button.isEnabled && button.accessibilityLabel() == "取消保存世界备份")
                precondition(label.frame.maxX < button.frame.minX && indicator.frame.maxY <= bar.view.bounds.height)
            }
            button.performClick(nil)
            precondition(!button.isEnabled && download.progress.phase == .cancelling)
            bar.detach(from: host)
            precondition(!host.isVisible && host.titlebarAccessoryViewControllers.isEmpty && host.contentView === page)
            return
        }
        if ["copy", "before", "after", "collision"].contains(mode) {
            let input = root.appendingPathComponent("input")
            if mode == "collision" { try Data("keep".utf8).write(to: path, options: .withoutOverwriting) }
            do {
                try download.saveWithInterrupt(input, at: mode)
                precondition(mode == "after" && download.progress.phase == .publishing)
                precondition(!download.progress.canCancel)
            } catch ExportError.cancelled {
                precondition(["copy", "before"].contains(mode) && download.progress.phase == .cancelling)
            } catch ExportError.destinationExists {
                precondition(mode == "collision")
            }
            return
        }

        download.start()
        var observed = false
        let observer = Task { @MainActor in
            await download.observeProgress { value in
                precondition(mode != "quick" && mode != "close")
                guard value.phase == .receiving, value.received > 0, !observed else { return }
                observed = true
                // URLSession may buffer part of the server's first 512 KiB.
                precondition(value.received <= 524288)
                precondition(value.canCancel && value.detail.contains("已接收"))
                if mode == "known" {
                    let fraction = Double(value.received) / 1048576
                    precondition(value.total == 1048576 && value.fraction == fraction)
                    precondition(value.detail.contains(String(Int(fraction * 100)) + "%"))
                } else {
                    precondition(value.total == nil && value.fraction == nil && !value.detail.contains("%"))
                }
                if mode == "cancel" {
                    download.cancel()
                    download.cancel()
                    precondition(!download.progress.canCancel)
                }
                print("received")
                fflush(stdout)
            }
        }
        if mode == "close" {
            observer.cancel()
            download.cancel()
        }
        for await result in replies {
            precondition(download.progress.phase == .finished)
            download.cancel()
            precondition(download.progress.phase == .finished && !download.progress.canCancel)
            let wanted: [String: String]
            switch mode {
            case "cancel", "close": wanted = ["state": "cancelled"]
            case "large", "corrupt": wanted = ["state": "error", "reason": "BACKUP_RESPONSE_INVALID"]
            case "changed": wanted = ["state": "error", "reason": "CLIENT_PACK_CHANGED"]
            case "redirect": wanted = ["state": "error", "reason": "BACKUP_UNAVAILABLE"]
            default: wanted = ["state": "saved"]
            }
            precondition(result == wanted, "incorrect native reply for " + mode)
        }
        if mode != "quick" { observer.cancel() }
        await observer.value
        precondition(observed == ["known", "chunked", "cancel"].contains(mode))
        // A late UI subscription also cannot resurrect a completed download.
        if mode == "quick" {
            await download.observeProgress { _ in preconditionFailure("stale progress") }
        }
    }
}
`;

test('native archive progress and exclusive publication', { skip: process.platform !== 'darwin' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blockisle-archive-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const source = fs.readFileSync(new URL('./MC001Shell.swift', import.meta.url), 'utf8');
  const production = source.match(/private struct ArchiveExport \{[\s\S]*?(?=private struct DaemonIdentity:)/)?.[0];
  assert.ok(production);
  const check = path.join(dir, 'check.swift');
  const binary = path.join(dir, 'check');
  fs.writeFileSync(check, 'import AppKit\nimport CryptoKit\n' + production + swift);
  execFileSync('/usr/bin/xcrun', ['swiftc', '-swift-version', '5', '-parse-as-library', check,
    fileURLToPath(new URL('./ConsoleFilePurpose.swift', import.meta.url)), '-o', binary], { timeout: 60_000 });

  const world = Buffer.alloc(1024 * 1024, 42);
  world.set([0x1f, 0x8b, 8]);
  const pack = Buffer.alloc(1024 * 1024, 30);
  pack.set([0x50, 0x4b, 3, 4]);
  const kit = Buffer.concat([pack, Buffer.alloc(3 * 1024 * 1024 + 1)]);
  fs.writeFileSync(path.join(dir, 'input'), world);
  const files = { known: pack, large: kit, kit, corrupt: pack, changed: pack };
  const pending = new Map();
  const requests = [];
  const server = http.createServer((request, response) => {
    const mode = request.url.slice(1);
    requests.push(mode);
    if (mode === 'redirect') {
      response.writeHead(302, { Location: '/not-allowed' }).end();
      return;
    }
    const content = files[mode] ?? world;
    const name = mode === 'kit' ? 'blockisle-kit-11111111-1111-4111-8111-111111111111.zip' :
      files[mode] ? 'blockisle-11111111-1111-4111-8111-111111111111.mrpack' :
        'mc001-backup-22222222-2222-4222-8222-222222222222.tar.gz';
    response.setHeader('Content-Type', files[mode] ? 'application/zip' : 'application/gzip');
    response.setHeader('Content-Disposition', 'attachment; filename="' + name + '"');
    if (!['chunked', 'cancel'].includes(mode)) response.setHeader('Content-Length', content.length);
    if (files[mode]) {
      response.setHeader('ETag', '"' + (mode === 'changed' ? 'b' : 'a').repeat(64) + '"');
      response.setHeader('X-BlockIsle-SHA256', mode === 'corrupt' ? '0'.repeat(64) :
        createHash('sha256').update(content).digest('hex'));
    }
    if (['known', 'chunked', 'cancel', 'close'].includes(mode)) {
      // Don't finish until Swift observes the streamed prefix. Cancellation
      // must release even a stalled chunked response without waiting for EOF.
      pending.set(mode, () => response.end(content.subarray(content.length / 2)));
      response.on('close', () => pending.delete(mode));
      response.write(content.subarray(0, content.length / 2));
    } else response.end(content);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  for (const mode of ['accessory', 'quick', 'known', 'chunked', 'cancel', 'close', 'copy', 'before', 'after',
    'collision', 'kit', 'large', 'corrupt', 'changed', 'redirect']) {
    await t.test(mode, async () => {
      const child = spawn(binary, [dir, mode, origin], { timeout: 12_000, cwd: dir,
        env: { PATH: '/usr/bin:/bin', TMPDIR: dir + '/', HOME: dir, CFFIXED_USER_HOME: dir } });
      let error = '';
      child.stderr.on('data', (data) => { error += data; });
      const lines = [];
      createInterface({ input: child.stdout }).on('line', (line) => {
        lines.push(line);
        if (line === 'received' && mode !== 'cancel') pending.get(mode)?.();
      });
      const [code, signal] = await once(child, 'close');
      assert.equal(code, 0, error || signal || mode);
      assert.deepEqual(lines, ['known', 'chunked', 'cancel'].includes(mode) ? ['received'] : []);
      assert.equal(pending.has(mode), false);
      const output = path.join(dir, mode);
      if (['quick', 'chunked', 'known', 'kit', 'after', 'collision'].includes(mode)) {
        const expected = mode === 'collision' ? Buffer.from('keep') : files[mode] ?? world;
        assert.ok(fs.readFileSync(output).equals(expected));
      } else assert.equal(fs.existsSync(output), false);
      assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith('.partial')), []);
    });
  }
  assert.ok(!requests.includes('not-allowed'));
});
