// A separate browser build, never an HTML transform of the online console.
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { build } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));
const { output } = await build({
  root,
  configFile: false,
  envFile: false,
  envPrefix: [],
  publicDir: false,
  plugins: [react()],
  build: {
    write: false,
    modulePreload: false,
    cssCodeSplit: false,
    assetsInlineLimit: () => true,
    license: { fileName: "LICENSES.txt" },
    rollupOptions: {
      input: join(root, "src/offline-player.tsx"),
      output: { format: "iife", inlineDynamicImports: true },
    },
  },
});

const entry = output.find(file => file.type === "chunk" && file.isEntry);
const styles = output.find(file => file.type === "asset" && file.fileName.endsWith(".css"));
const report = output.find(file => file.type === "asset" && file.fileName === "LICENSES.txt");
if (!entry || !styles || !report || output.length !== 3 || entry.imports.length || entry.dynamicImports.length) {
  throw Error("离线核对页必须只包含一个独立脚本、一份样式和一份依赖许可。");
}
for (const [id, mod] of Object.entries(entry.modules)) {
  const source = relative(root, id).replaceAll("\\", "/");
  if (mod.renderedLength && /^src\/(?:main\.tsx|app\/|api\/|features\/auth\/)/.test(source)) {
    throw Error("离线核对页不可引入控制台、会话或 API 模块。");
  }
}

const icon = "data:image/png;base64," + (await readFile(join(root, "public/blockisle.png"))).toString("base64");
// The HTML parser normalizes CRLF before checking CSP. Hash exactly the
// text between the tags, after substituting the shared brand image.
const inline = source => Buffer.from(source).toString("utf8").replace(/\r\n?/g, "\n").replaceAll("./blockisle.png", icon);
const script = inline(entry.code);
const css = inline(styles.source);
if (/<\/script\b|\/api\/v1\/|\bfetch\s*\(|\b(?:XMLHttpRequest|WebSocket|EventSource|localStorage|sessionStorage|sendBeacon)\b/i.test(script) ||
    /<\/style\b|@import\b|url\((?!\s*["']?(?:data:image\/|#))/i.test(css)) {
  throw Error("离线核对页含有不支持的脚本、凭据访问或外部资源。");
}
const licenses = Buffer.from(report.source).toString("utf8");
for (const pkg of ["react", "react-dom", "scheduler"]) {
  if (!licenses.includes("## " + pkg + " - ")) throw Error("离线页缺少依赖许可 " + pkg);
}
const escapeText = text => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const hash = text => "'sha256-" + createHash("sha256").update(text).digest("base64") + "'";
const policy = [
  "default-src 'none'", "base-uri 'none'", "form-action 'none'", "connect-src 'none'",
  "object-src 'none'", "frame-src 'none'", "worker-src 'none'", "img-src data:",
  "script-src " + hash(script), "style-src " + hash(css),
].join("; ");

const html = [
  "<!doctype html>",
  '<html lang="zh-CN"><head>',
  '<meta charset="utf-8">',
  '<meta http-equiv="Content-Security-Policy" content="' + policy + '">',
  '<meta name="referrer" content="no-referrer">',
  '<meta http-equiv="x-dns-prefetch-control" content="off">',
  '<meta name="viewport" content="width=device-width, initial-scale=1">',
  '<meta name="color-scheme" content="light dark">',
  "<title>离线核对玩家模组 · 方屿 BlockIsle</title>",
  '<link rel="icon" type="image/png" href="' + icon + '">',
  "<style>" + css + "</style>",
  '</head><body><div id="root">请将此文件保存到本机，再用支持 JavaScript 的浏览器打开。</div>',
  '<details class="offline-licenses"><summary>第三方软件许可</summary><pre>' + escapeText(licenses) + '</pre></details>',
  "<script>" + script + "</script>",
  "</body></html>",
  "",
].join("\n");

await writeFile(join(root, "dist/BlockIsle-Check.html"), html, { flag: "wx" });
