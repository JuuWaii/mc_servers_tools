// Run the shell's actual URLSession delegate and file publisher on loopback.
// The AppKit fixture never orders its window on screen. No WebView, daemon,
// user archive or debug bridge is involved.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { gzipSync } from 'node:zlib';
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
        if mode == "kit" {
            let root = "/api/v1/instances/" + instance + "/client-pack"
            precondition(!archive.includesModsTool && archive.endpoint == root + "/kit")
            var selection = ids
            selection["downloadPage"] = "mods"
            precondition(ArchiveExport(action: "saveClientPack", body: selection) == nil)
            let extended = ArchiveExport(action: action, body: selection)!
            precondition(extended.includesModsTool && extended.endpoint == root + "/kit-mods")
            precondition(extended.maxBytes == archive.maxBytes && extended.filename == archive.filename)
            precondition(extended.etag == archive.etag)
            selection["referenceVersions"] = "AAbb0011,Zz342199"
            let referenced = ArchiveExport(action: action, body: selection)!
            precondition(referenced.endpoint == root + "/reference/kit-mods")
            selection["downloadPage"] = "other"
            precondition(ArchiveExport(action: action, body: selection) == nil)
            selection = ["instanceId": instance, "downloadPage": "mods"]
            precondition(ArchiveExport(action: action, body: selection) == nil)
        }
        let destination = try ExportDestination(path)
        let (replies, reply) = AsyncStream<[String: String]>.makeStream()
        let download = NativeArchiveDownload(request: request, archive: archive, destination: destination,
                                             mayResume: { !["resume-owner", "resume-manual-owner"].contains(mode) }) { result in
            reply.yield(result)
            reply.finish()
        }
        if mode == "empty-suffix" {
            let stream = try WorldArchiveStream(maximum: archive.maxBytes)
            let input = try Data(contentsOf: root.appendingPathComponent("input"))
            try stream.append(input)
            let ack = try WorldArchiveStream.checkpoint(fd: stream.fd, count: stream.count)
            let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: [
                WorldArchiveStream.header: ack, "Cache-Control": "no-store", "Content-Length": "0",
            ])!
            try stream.accept(response, expected: ack)
            precondition(stream.total == Int64(input.count) && stream.gzip.complete)
            return
        }
        if mode == "meter" {
            let mib: Int64 = 1_048_576
            var meter = ArchiveRate()
            var p = ArchiveProgress(received: 48 * mib)
            precondition(meter.sample(p, now: 0) == nil)
            p.received += mib
            precondition(meter.sample(p, now: 0.5) == nil)
            let perSecond = ByteCountFormatter.string(fromByteCount: mib, countStyle: .file) + "/s"
            p.rateLabel = meter.sample(p, now: 1)
            precondition(p.rateLabel == perSecond && p.detail.contains(perSecond) && !p.detail.contains("约剩"))
            p.total = 60 * mib
            p.received += mib
            precondition(meter.sample(p, now: 2) == perSecond + "  ·  约剩 10 秒")
            precondition(meter.sample(p, now: 7) == "等待新数据…")
            p.received += mib
            precondition(meter.sample(p, now: 7.5)?.contains("/s") == true)
            precondition(meter.sample(p, now: 15) == nil)
            p.reconnecting = "核对备份中"
            precondition(meter.sample(p, now: 16) == nil)
            p.reconnecting = nil
            p.resumedFrom = p.received
            precondition(meter.sample(p, now: 18) == nil)
            p.received += mib
            precondition(meter.sample(p, now: 19) == nil)
            p.received += mib
            precondition(meter.sample(p, now: 20) == perSecond)
            p.resumedFrom = p.received - 1
            precondition(meter.sample(p, now: 21) == nil)
            for phase in [ArchiveProgress.Phase.pausing, .paused, .writing, .publishing, .cancelling, .finished] {
                p.phase = phase
                precondition(meter.sample(p, now: 22) == nil)
            }
            return
        }
        if mode == "accessory" {
            NSApplication.shared.setActivationPolicy(.prohibited)
            let host = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 680, height: 460),
                                styleMask: [.titled, .resizable], backing: .buffered, defer: true)
            let page = host.contentView
            let bar = ArchiveProgressAccessory()
            bar.attach(to: host, name: archive.displayName, download: download)
            precondition(host.titlebarAccessoryViewControllers.first === bar && host.contentView === page)
            let buttons = bar.view.subviews.compactMap { $0 as? NSButton }
            let button = buttons.first { $0.title == "取消保存" }!
            let pause = buttons.first { $0.title == "暂停" }!
            let indicator = bar.view.subviews.compactMap { $0 as? NSProgressIndicator }.first!
            let label = bar.view.subviews.compactMap { $0 as? NSTextField }.first!
            func checkSpacing(_ stage: String) {
                bar.view.layoutSubtreeIfNeeded()
                let next = pause.isHidden ? button : pause
                precondition(label.frame.maxX < next.frame.minX,
                    "\(stage): text \(label.frame) overlaps action \(next.frame)")
                if !pause.isHidden {
                    precondition(pause.frame.maxX < button.frame.minX,
                        "\(stage): pause \(pause.frame) overlaps cancel \(button.frame)")
                }
            }
            for appearance in [NSAppearance.Name.aqua, .darkAqua] {
                host.appearance = NSAppearance(named: appearance)
                bar.render(ArchiveProgress(received: 123))
                precondition(indicator.isIndeterminate && label.stringValue.contains("世界备份"))
                precondition(pause.isHidden && !pause.isEnabled)
                bar.render(ArchiveProgress(received: 123, resumable: true))
                bar.view.layoutSubtreeIfNeeded()
                precondition(!pause.isHidden && pause.isEnabled && pause.title == "暂停")
                precondition(pause.accessibilityLabel() == "暂停保存世界备份")
                checkSpacing("receiving")
                bar.render(ArchiveProgress(phase: .pausing, received: 123))
                precondition(!pause.isEnabled && button.isEnabled)
                checkSpacing("pausing")
                bar.render(ArchiveProgress(phase: .paused, received: 123))
                precondition(pause.isEnabled && pause.title == "继续" && button.isEnabled)
                checkSpacing("paused")
                precondition(indicator.isHidden && label.stringValue.contains("已暂停"))
                bar.render(ArchiveProgress(phase: .paused, received: 200, total: 400))
                precondition(!indicator.isHidden && indicator.doubleValue == 0.5)
                bar.render(ArchiveProgress(received: 123, resumedFrom: 123, resumable: true))
                precondition(pause.isHidden && !indicator.isHidden && indicator.isIndeterminate)
                bar.render(ArchiveProgress(received: 123, total: 123, resumable: true))
                precondition(pause.isHidden)
                bar.render(ArchiveProgress(received: 200, total: 400))
                precondition(indicator.doubleValue == 0.5 && label.stringValue.contains("50%"))
                bar.render(ArchiveProgress(phase: .writing, received: 400, total: 400, written: 100))
                bar.view.layoutSubtreeIfNeeded()
                precondition(!indicator.isIndeterminate && indicator.doubleValue == 0.25)
                precondition(button.isEnabled && button.accessibilityLabel() == "取消保存世界备份")
                checkSpacing("writing")
                precondition(indicator.frame.maxY <= bar.view.bounds.height)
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

        if mode.hasPrefix("resume-") {
            download.start()
            if mode.hasPrefix("resume-manual") {
                let steps = mode == "resume-manual-twice" ? [1_048_576 + 37, 2_097_152] :
                    (["resume-manual-mixed", "resume-manual-budget"].contains(mode) ? [2_097_152] : [1_048_576 + 37])
                let showBar = mode == "resume-manual-twice"
                var host: NSWindow?
                let bar = showBar ? ArchiveProgressAccessory() : nil
                if let bar {
                    NSApplication.shared.setActivationPolicy(.prohibited)
                    let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 680, height: 460),
                                          styleMask: [.titled], backing: .buffered, defer: true)
                    bar.attach(to: window, name: archive.displayName, download: download)
                    host = window
                }
                for cut in steps {
                    for _ in 0..<800 {
                        let p = download.progress
                        if p.received == Int64(cut) && p.canPause || p.phase == .finished { break }
                        try await Task.sleep(nanoseconds: 10_000_000)
                    }
                    let active = download.progress
                    precondition(active.canPause && active.received == Int64(cut))
                    if let bar {
                        bar.render(active)
                        bar.view.subviews.compactMap { $0 as? NSButton }.first { $0.title == "暂停" }!.performClick(nil)
                    }
                    download.pause()
                    download.pause()
                    if mode == "resume-manual-close" {
                        download.cancel()
                        break
                    }
                    for _ in 0..<350 {
                        if download.progress.phase != .pausing { break }
                        try await Task.sleep(nanoseconds: 10_000_000)
                    }
                    let held = download.progress
                    precondition(held.phase == .paused && held.canCancel && !held.canPause && held.received == Int64(cut))
                    precondition(held.detail.contains("已暂停") && held.reconnecting == nil)
                    try await Task.sleep(nanoseconds: 90_000_000)
                    precondition(download.progress == held && !FileManager.default.fileExists(atPath: path.path))
                    if mode == "resume-manual-cancel" {
                        download.cancel()
                        download.cancel()
                        download.continueSaving()
                        break
                    }
                    if mode == "resume-manual-collision" { try Data("keep".utf8).write(to: path, options: .withoutOverwriting) }
                    if let bar {
                        bar.render(held)
                        bar.view.subviews.compactMap { $0 as? NSButton }.first { $0.title == "继续" }!.performClick(nil)
                    }
                    download.continueSaving()
                    download.continueSaving()
                    if mode == "resume-manual-abort" { download.cancel() }
                }
                bar?.detach(from: host)
            }
            if mode == "resume-cancel" {
                for _ in 0..<250 {
                    if download.progress.reconnecting != nil || download.progress.phase == .finished { break }
                    try await Task.sleep(nanoseconds: 10_000_000)
                }
                let progress = download.progress
                print(progress.canCancel && progress.detail.contains("重连") && progress.received > 0 ? "waiting" : "unexpected")
                download.cancel()
            }
            for await result in replies {
                precondition(download.progress.phase == .finished && !download.progress.canCancel)
                print(result["reason"] ?? result["state"] ?? "?")
                print(result["resumedBytes"] ?? "0")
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
                precondition(value.canCancel && !value.canPause && value.detail.contains("已接收"))
                download.pause()
                precondition(download.progress.phase == .receiving)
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
  fs.writeFileSync(check, 'import AppKit\nimport CryptoKit\nimport zlib\n' + production + swift);
  execFileSync('/usr/bin/xcrun', ['swiftc', '-swift-version', '5', '-parse-as-library', check,
    fileURLToPath(new URL('./ConsoleFilePurpose.swift', import.meta.url)), '-o', binary], { timeout: 60_000 });

  const world = gzipSync(Buffer.alloc(1024 * 1024 - 512, 42), { level: 0 });
  const pack = Buffer.alloc(1024 * 1024, 30);
  pack.set([0x50, 0x4b, 3, 4]);
  const kit = Buffer.concat([pack, Buffer.alloc(3 * 1024 * 1024 + 1)]);
  fs.writeFileSync(path.join(dir, 'input'), world);
  const files = { known: pack, large: kit, kit, corrupt: pack, changed: pack };
  const mib = 1024 * 1024;
  const longer = gzipSync(Buffer.alloc(3 * mib + 17, 99), { level: 0 });
  const resumeHeader = 'x-blockisle-backup-resume';
  const requestLog = new Map();
  const held = new Set();
  const boundaries = [0, mib + 37, 2 * mib, 2 * mib + 271, 2 * mib + 16_384];
  function prefix(offset) {
    const outer = createHash('sha256');
    for (let i = 0; i < offset; i += mib) {
      outer.update(createHash('sha256').update(longer.subarray(i, Math.min(offset, i + mib))).digest());
    }
    return 'v1 ' + offset + ' ' + outer.digest('hex');
  }
  function resumeFixture(request, response, mode) {
    const list = requestLog.get(mode) ?? [];
    const turn = list.length;
    const manual = mode.startsWith('resume-manual');
    assert.ok(!held.has(mode), 'previous request still holds the lease');
    const offset = mode === 'resume-eof' && turn ? longer.length : boundaries[turn];
    const header = request.headers[resumeHeader];
    list.push({ match: header === (turn ? prefix(offset) : undefined), range: request.headers.range });
    requestLog.set(mode, list);
    response.setHeader('Cache-Control', 'no-store');
    if (mode !== 'resume-old') response.setHeader(resumeHeader, turn ? header ?? 'missing' : 'v1');
    if (manual) {
      // A manual pause must end the HTTP request. No timer or server EOF.
      const mixed = ['resume-manual-mixed', 'resume-manual-budget'].includes(mode);
      if ((mixed ? turn === 1 : !turn) || (turn === 1 && mode === 'resume-manual-twice')) {
        held.add(mode);
        response.once('close', () => held.delete(mode));
        response.write(longer.subarray(offset, boundaries[turn + 1]));
        return;
      }
      if (mixed && (turn < 3 || mode === 'resume-manual-budget')) {
        response.write(longer.subarray(offset, boundaries[turn + 1]), () => setTimeout(() => response.destroy(), 35));
        return;
      }
      if (mode === 'resume-manual-wrong') response.setHeader(resumeHeader, prefix(18));
      if (mode === 'resume-manual-changed') return response.writeHead(409).end();
      return response.end(longer.subarray(offset));
    }
    if (mode === 'resume-crc') {
      const bad = Buffer.from(longer);
      bad[bad.length - 8] ^= 1;
      return response.end(bad);
    }
    if (mode === 'resume-junk') return response.end(Buffer.concat([longer, Buffer.from('junk')]));
    if (turn && mode === 'resume-refused') return response.writeHead(429).end();
    if (turn && mode === 'resume-changed') return response.writeHead(409).end();
    if (turn && mode === 'resume-full') {
      response.setHeader(resumeHeader, 'v1');
      return response.end(longer);
    }
    if (turn && mode === 'resume-missing') response.removeHeader(resumeHeader);
    if (turn && mode === 'resume-wrong') response.setHeader(resumeHeader, prefix(18));
    if (turn && mode === 'resume-range') response.setHeader('Content-Range', 'bytes 0-19/20');
    if (mode === 'resume-sized' || mode === 'resume-length') {
      response.setHeader('Content-Length', longer.length - offset + Number(turn > 0 && mode === 'resume-length'));
    }
    // Interrupt the HTTP body after an exact prefix, without a terminating
    // chunk. This also exercises a zero-byte suffix and two non-identical cuts.
    if (!turn || (turn === 1 && mode === 'resume-chunked') || mode === 'resume-exhausted') {
      const end = mode === 'resume-eof' ? longer.length : turn === 0 ? mib + 37 : turn === 1 ? 2 * mib : 2 * mib + 271;
      response.write(longer.subarray(offset, end), () => setTimeout(() => response.destroy(), 35));
      return;
    }
    if (mode === 'resume-eof') response.setHeader('Content-Length', '0');
    response.end(longer.subarray(offset));
  }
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
    if (mode.startsWith('resume-')) return resumeFixture(request, response, mode);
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
  for (const mode of ['accessory', 'meter', 'empty-suffix', 'quick', 'known', 'chunked', 'cancel', 'close', 'copy', 'before', 'after',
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
  const checks = [
    ['chunked', 3, 'saved', 2 * mib],
    ['sized', 2, 'saved', mib + 37],
    ['eof', 2, 'saved', longer.length],
    ['old', 1, 'BACKUP_TRANSFER_FAILED'],
    ['crc', 1, 'BACKUP_RESPONSE_INVALID'],
    ['junk', 1, 'BACKUP_RESPONSE_INVALID'],
    ['cancel', 1, 'cancelled'],
    ['owner', 1, 'BACKUP_DAEMON_UNAVAILABLE'],
    ['full', 2, 'BACKUP_RESPONSE_INVALID'],
    ['missing', 2, 'BACKUP_RESPONSE_INVALID'],
    ['wrong', 2, 'BACKUP_RESPONSE_INVALID'],
    ['range', 2, 'BACKUP_RESPONSE_INVALID'],
    ['length', 2, 'BACKUP_RESPONSE_INVALID'],
    ['refused', 2, 'BACKUP_UNAVAILABLE'],
    ['changed', 2, 'BACKUP_UNAVAILABLE'],
    ['exhausted', 3, 'BACKUP_TRANSFER_FAILED'],
    ['manual-mixed', 4, 'saved', 2 * mib + 271],
    ['manual-budget', 4, 'BACKUP_TRANSFER_FAILED'],
    ['manual-twice', 3, 'saved', 2 * mib],
    ['manual', 2, 'saved', mib + 37],
    ['manual-close', 1, 'cancelled'],
    ['manual-cancel', 1, 'cancelled'],
    ['manual-abort', 1, 'cancelled'],
    ['manual-owner', 1, 'BACKUP_DAEMON_UNAVAILABLE'],
    ['manual-wrong', 2, 'BACKUP_RESPONSE_INVALID'],
    ['manual-changed', 2, 'BACKUP_UNAVAILABLE'],
    ['manual-collision', 2, 'BACKUP_DESTINATION_EXISTS'],
  ];
  for (let i = 0; i < checks.length; i += 4) {
    await Promise.all(checks.slice(i, i + 4).map(async ([scenario, count, result, reused = 0]) => {
      const mode = 'resume-' + scenario;
      const child = spawn(binary, [dir, mode, origin], { timeout: 18_000, cwd: dir,
        env: { PATH: '/usr/bin:/bin', TMPDIR: dir + '/', HOME: dir, CFFIXED_USER_HOME: dir } });
      let error = '';
      child.stderr.on('data', (data) => { error += data; });
      const lines = [];
      createInterface({ input: child.stdout }).on('line', (line) => lines.push(line));
      const [code, signal] = await once(child, 'close');
      assert.equal(code, 0, error || signal || mode);
      // With a complete gzip and only the HTTP terminator lost, Foundation
      // can either report success or ask us to retry. In both cases require
      // the exact file. The empty suffix is also exercised directly above.
      const fullBody = scenario === 'eof' && requestLog.get(mode)?.length === 1;
      assert.deepEqual(lines, [...(scenario === 'cancel' ? ['waiting'] : []), result, String(fullBody ? 0 : reused)], mode);
      assert.deepEqual(requestLog.get(mode), Array.from({ length: fullBody ? 1 : count }, () => ({ match: true, range: undefined })), mode);
      const output = path.join(dir, mode);
      if (result === 'saved') assert.ok(fs.readFileSync(output).equals(longer), mode);
      else if (scenario === 'manual-collision') assert.equal(fs.readFileSync(output, 'utf8'), 'keep');
      else assert.equal(fs.existsSync(output), false, mode);
      assert.equal(held.has(mode), false, mode);
    }));
  }
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith('.partial')), []);
  assert.ok(!requests.includes('not-allowed'));
});
