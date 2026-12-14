/// <reference types="vitest/config" />
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { acceptsDevToken } from "./dev-proxy";

/**
 * MC-001 前端联调配置（仅开发期使用；正式验收由后端 /app 托管构建产物）。
 * - 目标后端：MC001_BACKEND_ORIGIN（默认 http://127.0.0.1:31000）
 * - 会话令牌：MC001_DEV_TOKEN 或 MC001_DEV_TOKEN_FILE；只在 Vite 代理层注入
 *   Authorization 头，绝不进入页面 URL、localStorage、构建产物或日志。
 * - 代理同时改写 Origin（后端只接受自身 origin，浏览器来源是 Vite dev origin）。
 */
const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
const target = env.MC001_BACKEND_ORIGIN ?? "http://127.0.0.1:31000";

function devToken(): string | null {
  if (env.MC001_DEV_TOKEN) return env.MC001_DEV_TOKEN.trim();
  if (env.MC001_DEV_TOKEN_FILE) {
    try {
      return readFileSync(env.MC001_DEV_TOKEN_FILE, "utf8").trim();
    } catch {
      return null;
    }
  }
  return null;
}

const token = devToken();
if (!token) {
  // 不静默编造令牌：开发时缺令牌就让 API 返回 401，界面如实显示未授权，
  // 便于验证权限/错误路径；启动时打印一次提示。
  console.warn(
    "[mc001] 未设置 MC001_DEV_TOKEN / MC001_DEV_TOKEN_FILE：/api 请求将不带 Authorization，界面会显示未授权错误（这是真实后端响应，不是 mock）。",
  );
}

export default defineConfig({
  plugins: [react(), {
    name: "precompress-console-assets",
    apply: "build",
    enforce: "post",
    // Vite rewrites dynamic imports during generateBundle. Compress the final
    // code, after preload placeholders have been replaced with asset paths.
    generateBundle: {
      order: "post",
      handler(_options, bundle) {
        // Keep the public asset list and HTML references unchanged. The desktop
        // package hashes the whole dist tree, including these representations.
        for (const output of Object.values(bundle)) {
          if (!/^assets\/[\w.-]+\.(?:js|css)$/.test(output.fileName)) continue;
          const source = output.type === "chunk" ? output.code : output.source;
          const compressed = gzipSync(source, { level: 9 });
          if (compressed.length >= Buffer.byteLength(source)) continue;
          this.emitFile({ type: "asset", fileName: "encoded/" + output.fileName + ".gz", source: compressed });
        }
      },
    },
  }],
  server: {
    host: "127.0.0.1",
    port: 5199,
    strictPort: true,
    proxy: {
      "/api": {
        target,
        changeOrigin: true,
        configure(proxy) {
          proxy.on("proxyReq", (proxyReq) => {
            proxyReq.setHeader("origin", target);
            // Guest requests have their own credentials, even in development.
            if (token && acceptsDevToken(proxyReq.path)) proxyReq.setHeader("authorization", `Bearer ${token}`);
          });
        },
      },
      "/health": { target, changeOrigin: true },
      "/app/player-mods.html": { target, changeOrigin: true },
    },
  },
  build: {
    outDir: "dist",
    rollupOptions: { input: ["index.html", "player-receive.html"] },
    emptyOutDir: true,
    sourcemap: false,
    license: { fileName: "LICENSES.txt" },
    // 后端 /app 托管时使用相对资源路径，避免绝对路径假设
    assetsDir: "assets",
  },
  base: "./",
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}"],
    setupFiles: ["./src/test/setup.ts"],
    css: false,
  },
});
