import { createHash } from 'node:crypto';
import fs, { constants } from 'node:fs';
import path from 'node:path';
import { ApiError } from '../core/errors.js';

const maxPageBytes = 1024 * 1024;
const cdn = 'https://cdn.modrinth.com/data/';
const unavailable = (download = false) => new ApiError('CLIENT_PACK_KIT_UNAVAILABLE',
  download ? '模组下载页缺失、已变更或无法安全读取。请改用不含下载页的玩家套件，或重新安装完整的方屿。' :
  '离线核对页缺失、已变更或无法安全读取。请单独下载客户端包，或重新安装完整的方屿。', { status: 503 });
const envelope = new RegExp([
  '^<link rel="icon" type="image/png" href="data:image/png;base64,[A-Za-z0-9+/]+=*">',
  '<style></style>',
  '</head><body><div id="root">[^<>]+</div>',
  '<details class="offline-licenses"><summary>[^<>]+</summary><pre>[^<>]+</pre></details>',
  '<script></script>',
  '</body></html>',
  '$',
].join('\n'));

function stamp(st) {
  return [st.dev, st.ino, st.birthtimeNs, st.ctimeNs, st.mtimeNs, st.mode, st.nlink, st.size].join(':');
}

// Capture the installed build, never an instance path or a URL. Only stat
// the fixed entries at startup. Never cache an HTML document between calls.
export const pinKitChecker = dist => pinPage(dist, false);
export const pinKitDownloader = dist => pinPage(dist, true);

function pinPage(dist, download) {
  const file = path.join(dist, download ? 'BlockIsle-Mods.html' : 'BlockIsle-Check.html');
  const paths = [path.dirname(dist), dist, path.join(dist, 'index.html'), file];
  function inspect() {
    return paths.map((name, i) => {
      const st = fs.lstatSync(name, { bigint: true });
      const valid = i < 2 ? st.isDirectory() : st.isFile() && st.nlink === 1n && st.size > 0n;
      if (!valid || (name === file && st.size > maxPageBytes) || fs.realpathSync(name) !== name) throw unavailable();
      // Installing or removing the optional sibling changes dist's timestamps.
      // Pin directory identity independently of its contents, and the entire
      // stamp (including change time) of both index.html and the chosen page.
      return name === dist ? [st.dev, st.ino, st.birthtimeNs, st.mode].join(':') : stamp(st);
    });
  }
  let pinned;
  try { pinned = inspect(); } catch { return null; }
  return {
    file, expected: pinned.at(-1), download,
    check() {
      try {
        if (inspect().every((value, i) => value === pinned[i])) return;
      } catch { /* No filesystem details in the response. */ }
      throw unavailable(download);
    },
  };
}

// Match the self-contained output of build-offline-player.mjs, including the
// two CSP hashes. Never package the SPA fallback, partial HTML or external JS.
// The installed app is the trust boundary. These checks detect corruption,
// not the authenticity of a distribution.
function validatePage(bytes, download) {
  if (bytes.includes(0)) throw unavailable(download);
  let html = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const digest = tag => {
    const start = html.indexOf('<' + tag + '>');
    const end = html.indexOf('</' + tag + '>');
    if (start < 0 || end <= start + tag.length + 2) throw unavailable();
    const content = html.slice(start + tag.length + 2, end);
    // Inline text is LF-normalized before hashing in the build and browser.
    if (content.includes('\r')) throw unavailable(download);
    if (tag === 'script'
      ? /<\/script\b|\/api\/v1\/|\b(?:XMLHttpRequest|WebSocket|EventSource|localStorage|sessionStorage|sendBeacon)\b/i.test(content) ||
        (download ? !content.includes(cdn) || /document\.cookie|indexedDB/i.test(content) : /\bfetch\s*\(/i.test(content))
      : /<\/style\b|@import\b|url\((?!\s*["']?(?:data:image\/|#))/i.test(content)) throw unavailable();
    // A literal "<script>" in the compiled JS is not a second HTML tag.
    html = html.slice(0, start + tag.length + 2) + html.slice(end);
    return "'sha256-" + createHash('sha256').update(content).digest('base64') + "'";
  };
  const policy = "default-src 'none'; base-uri 'none'; form-action 'none'; connect-src " + (download ? cdn : "'none'") + "; " +
    "object-src 'none'; frame-src 'none'; worker-src 'none'; img-src data:; " +
    'script-src ' + digest('script') + '; style-src ' + digest('style');
  const head = '<!doctype html>\n<html lang="zh-CN"><head>\n<meta charset="utf-8">\n' +
    '<meta http-equiv="Content-Security-Policy" content="' + policy + '">\n' +
    '<meta name="referrer" content="no-referrer">\n<meta http-equiv="x-dns-prefetch-control" content="off">\n' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">\n<meta name="color-scheme" content="light dark">\n' +
    '<title>' + (download ? '下载玩家模组' : '离线核对玩家模组') + ' · 方屿 BlockIsle</title>\n';
  // The build escapes all license text. Check the remaining markup without
  // accepting extra tags or attributes from an unrelated HTML file.
  if (!html.startsWith(head) || !envelope.test(html.slice(head.length))) throw unavailable();
}

// A missing optional page (null) must not silently become a four-file kit
// (undefined). Reject a broken installation before any public metadata lookup.
export function checkKitBuild(checker, downloader) {
  if (!checker) throw unavailable();
  if (downloader === undefined) return checker.check();
  if (!downloader) throw unavailable(true);
  // Only the first check of the combined capability parses HTML. Retain
  // no page bytes. Later checks revalidate the same installed identities.
  const readingDownloader = downloader.valid === undefined;
  for (const pin of [checker, downloader]) {
    if (pin.valid === undefined) kitCheckerBytes(pin);
    else if (!pin.valid) throw unavailable(pin.download);
    else pin.check();
  }
  if (readingDownloader) checker.check();
}

export function kitModsAvailable(checker, downloader) {
  if (!downloader) return false;
  try { checkKitBuild(checker, downloader); return true; }
  catch { return false; }
}

// Read each bounded regular file synchronously after the final manifest and
// session checks. No await can interleave an instance change with sending it.
export function kitCheckerBytes(pin) {
  try {
    const { file, expected, download } = pin;
    pin.check();
    const fd = fs.openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = fs.fstatSync(fd, { bigint: true });
      if (stamp(st) !== expected) throw unavailable();
      const bytes = Buffer.allocUnsafe(Number(st.size));
      let offset = 0;
      while (offset < bytes.length) {
        const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (count === 0) throw unavailable();
        offset += count;
      }
      if (stamp(fs.fstatSync(fd, { bigint: true })) !== expected) throw unavailable();
      pin.check();
      pin.valid = false;
      validatePage(bytes, download);
      pin.valid = true;
      return bytes;
    } finally { fs.closeSync(fd); }
  } catch { throw unavailable(pin?.download); }
}
