import { createHash } from 'node:crypto';
import fs, { constants } from 'node:fs';
import path from 'node:path';
import { ApiError } from '../core/errors.js';

const maxCheckerBytes = 1024 * 1024;
const unavailable = () => new ApiError('CLIENT_PACK_KIT_UNAVAILABLE',
  '离线核对页缺失、已变更或无法安全读取。请单独下载客户端包，或重新安装完整的方屿。', { status: 503 });
const envelope = new RegExp([
  '^<title>[^<>]+</title>',
  '<link rel="icon" type="image/png" href="data:image/png;base64,[A-Za-z0-9+/]+=*">',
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
export function pinKitChecker(dist) {
  const file = path.join(dist, 'BlockIsle-Check.html');
  const paths = [path.dirname(dist), dist, path.join(dist, 'index.html'), file];
  function inspect() {
    return paths.map((name, i) => {
      const st = fs.lstatSync(name, { bigint: true });
      const valid = i < 2 ? st.isDirectory() : st.isFile() && st.nlink === 1n && st.size > 0n;
      if (!valid || (name === file && st.size > maxCheckerBytes) || fs.realpathSync(name) !== name) throw unavailable();
      return stamp(st);
    });
  }
  let pinned;
  try { pinned = inspect(); } catch { return null; }
  return () => {
    if (inspect().some((value, i) => value !== pinned[i])) throw unavailable();
    return { file, expected: pinned.at(-1) };
  };
}

// Match the self-contained output of build-offline-player.mjs, including the
// two CSP hashes. Never package the SPA fallback, partial HTML or external JS.
// The installed app is the trust boundary. These checks detect corruption,
// not the authenticity of a distribution.
function validatePage(bytes) {
  let html = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const digest = tag => {
    const start = html.indexOf('<' + tag + '>');
    const end = html.indexOf('</' + tag + '>');
    if (start < 0 || end <= start + tag.length + 2) throw unavailable();
    const content = html.slice(start + tag.length + 2, end);
    if (tag === 'script'
      ? /<\/script\b|\/api\/v1\/|\bfetch\s*\(|\b(?:XMLHttpRequest|WebSocket|EventSource|localStorage|sessionStorage|sendBeacon)\b/i.test(content)
      : /<\/style\b|@import\b|url\((?!\s*["']?(?:data:image\/|#))/i.test(content)) throw unavailable();
    // A literal "<script>" in the compiled JS is not a second HTML tag.
    html = html.slice(0, start + tag.length + 2) + html.slice(end);
    return "'sha256-" + createHash('sha256').update(content).digest('base64') + "'";
  };
  const policy = "default-src 'none'; base-uri 'none'; form-action 'none'; connect-src 'none'; " +
    "object-src 'none'; frame-src 'none'; worker-src 'none'; img-src data:; " +
    'script-src ' + digest('script') + '; style-src ' + digest('style');
  const head = '<!doctype html>\n<html lang="zh-CN"><head>\n<meta charset="utf-8">\n' +
    '<meta http-equiv="Content-Security-Policy" content="' + policy + '">\n' +
    '<meta name="referrer" content="no-referrer">\n<meta http-equiv="x-dns-prefetch-control" content="off">\n' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">\n<meta name="color-scheme" content="light dark">\n';
  // The build escapes all license text. Check the remaining markup without
  // accepting extra tags or attributes from an unrelated HTML file.
  if (!html.startsWith(head) || !envelope.test(html.slice(head.length))) throw unavailable();
}

// Fail before doing any public metadata lookup if the build is unavailable.
export function checkKitBuild(pin) {
  if (!pin) throw unavailable();
  try { return pin(); } catch { throw unavailable(); }
}

// Read one bounded regular file synchronously after the final manifest and
// session checks. No await can interleave an instance change with sending it.
export function kitCheckerBytes(pin) {
  try {
    const { file, expected } = checkKitBuild(pin);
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
      pin();
      validatePage(bytes);
      return bytes;
    } finally { fs.closeSync(fd); }
  } catch { throw unavailable(); }
}
