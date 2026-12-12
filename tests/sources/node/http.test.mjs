import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import https from "node:https";
import { EventEmitter } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

import { allowedHostsFor, SOURCE_CATALOG } from "../../../backend/sources/catalog.mjs";
import {
  downloadVerified,
  isPublicAddress,
  safeGet,
  validateUrl,
} from "../../../backend/sources/http.mjs";

const MOJANG_HOSTS = ["piston-data.mojang.com"];
const publicResolver = async () => [{ address: "93.184.216.34", family: 4 }];

function response(status, body = "", headers = {}) {
  return {
    status,
    headers,
    stream: Readable.from(body ? [Buffer.from(body)] : []),
  };
}

test("catalog: hosts and disabled CurseForge", () => {
  const hosts = allowedHostsFor(["mojang", "paper", "modrinth"]);
  assert.ok(hosts.has("piston-data.mojang.com"));
  assert.ok(hosts.has("fill.papermc.io"));
  assert.ok(hosts.has("cdn.modrinth.com"));
  assert.ok(!hosts.has("evil.example"));
  assert.equal(SOURCE_CATALOG.curseforge.status, "disabled");
});

test("url policy accepts official https", () => {
  const v = validateUrl(
    "https://piston-data.mojang.com/v1/objects/x/server.jar",
    MOJANG_HOSTS
  );
  assert.equal(v.ok, true, v.problems.join(";"));
});

test("url policy rejects scheme/ip/credentials/port/host", () => {
  const cases = [
    "http://piston-data.mojang.com/x",
    "https://127.0.0.1/x",
    "https://169.254.169.254/latest/meta-data",
    "https://user:pass@piston-data.mojang.com/x",
    "https://evil.example/x",
    "https://piston-data.mojang.com:8443/x",
    "https://[::1]/x",
  ];
  for (const url of cases) {
    const v = validateUrl(url, MOJANG_HOSTS);
    assert.equal(v.ok, false, `should reject ${url}`);
  }
});

test("public address classifier", () => {
  for (const ip of ["93.184.216.34", "1.1.1.1", "2606:4700:4700::1111"]) {
    assert.equal(isPublicAddress(ip), true, ip);
  }
  for (const ip of ["127.0.0.1", "10.0.0.1", "192.168.1.1", "169.254.1.1", "::1", "fc00::1", "fe80::1"]) {
    assert.equal(isPublicAddress(ip), false, ip);
  }
});

test("safeGet follows allowlisted redirect hops", async () => {
  const calls = [];
  const requestImpl = async (url) => {
    calls.push(url);
    if (calls.length === 1) {
      return response(302, "", { location: "/v1/step2" });
    }
    return response(200, "ok");
  };
  const { status, finalUrl, chain } = await safeGet(
    "https://piston-data.mojang.com/v1/objects/x/server.jar",
    { allowedHosts: MOJANG_HOSTS, requestImpl, resolver: publicResolver }
  );
  assert.equal(status, 200);
  assert.equal(chain.length, 2);
  assert.match(finalUrl, /\/v1\/step2$/);
  assert.match(calls[1], /^https:\/\/piston-data\.mojang\.com\/v1\/step2$/);
});

test("safeGet rejects cross-host redirect", async () => {
  const requestImpl = async () =>
    response(302, "", { location: "https://evil.example/x" });
  await assert.rejects(
    safeGet("https://piston-data.mojang.com/x", {
      allowedHosts: MOJANG_HOSTS,
      requestImpl,
      resolver: publicResolver,
    }),
    (e) => e.code === "REDIRECT_BLOCKED"
  );
});

test("safeGet rejects private DNS even with allowlisted host", async () => {
  const resolver = async () => [{ address: "10.0.0.5", family: 4 }];
  await assert.rejects(
    safeGet("https://piston-data.mojang.com/x", {
      allowedHosts: MOJANG_HOSTS,
      resolver,
      requestImpl: async () => response(200, "x"),
    }),
    (e) => e.code === "PRIVATE_ADDRESS"
  );
});

test("downloadVerified writes only after hash match", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mc-src-"));
  try {
    const body = "hello-mc";
    const sha256 = createHash("sha256").update(body).digest("hex");
    const dest = join(dir, "artifact.bin");
    const requestImpl = async () =>
      response(200, body, { "content-length": String(body.length) });
    const result = await downloadVerified("https://piston-data.mojang.com/x.jar", {
      dest,
      allowedHosts: MOJANG_HOSTS,
      hashes: { sha256 },
      size: body.length,
      requestImpl,
      resolver: publicResolver,
    });
    assert.equal(result.ok, true);
    assert.equal(result.hashes.sha256, sha256);
    assert.equal(await readFile(dest, "utf8"), body);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("downloadVerified deletes partial on hash mismatch", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mc-src-"));
  try {
    const dest = join(dir, "artifact.bin");
    const requestImpl = async () =>
      response(200, "bad", { "content-length": "3" });
    await assert.rejects(
      downloadVerified("https://piston-data.mojang.com/x.jar", {
        dest,
        allowedHosts: MOJANG_HOSTS,
        hashes: { sha256: "0".repeat(64) },
        size: 3,
        requestImpl,
        resolver: publicResolver,
      }),
      (e) => e.code === "HASH_MISMATCH"
    );
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("verified streaming bodies outlive the header deadline while bytes arrive", async t => {
  const dir = await mkdtemp(join(tmpdir(), "mc-streaming-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const body = Buffer.from("slow but steady");
  let aborted = false;
  // Mock the HTTPS socket, not requestImpl: the pinned transport's timer must
  // also be disarmed after headers. Time is scaled down for this regression.
  t.mock.method(https, "request", (options, respond) => {
    assert.equal(options.timeout, 100);
    const request = new EventEmitter();
    const stream = Readable.from((async function* () {
      for (const byte of body) {
        await delay(30);
        yield Buffer.from([byte]);
      }
    })());
    stream.statusCode = 200;
    stream.headers = { "content-length": String(body.length) };
    stream.once("close", () => request.emit("close"));
    request.setTimeout = ms => assert.equal(ms, 0);
    request.destroy = err => {
      aborted = true;
      stream.destroy(err);
      request.emit("error", err);
    };
    request.end = () => queueMicrotask(() => respond(stream));
    return request;
  });
  const dest = join(dir, "verified.bin");
  const result = await downloadVerified("https://piston-data.mojang.com/test.jar", {
    dest, allowedHosts: MOJANG_HOSTS, resolver: publicResolver,
    size: body.length, hashes: { sha256: createHash("sha256").update(body).digest("hex") },
    timeoutMs: 100, idleTimeoutMs: 150,
  });
  assert.equal(aborted, false);
  assert.equal(result.size, body.length);
  assert.deepEqual(await readFile(dest), body);
});

test("pre-cancel, header abort and destroyed body all report CANCELED without retaining a partial", async t => {
  const dir = await mkdtemp(join(tmpdir(), "mc-source-abort-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const phase of ["pre", "headers", "body"]) {
    const controller = new AbortController();
    if (phase === "pre") controller.abort();
    let requests = 0;
    const requestImpl = async () => {
      requests++;
      if (phase === "headers") {
        controller.abort(new Error("private reason"));
        throw Object.assign(new Error("closed"), { code: "ECONNRESET" });
      }
      return response(200, "prefix");
    };
    await assert.rejects(downloadVerified("https://piston-data.mojang.com/test.jar", {
      dest: join(dir, "final.jar"), partialPath: join(dir, "partial.jar"), keepPartial: true,
      allowedHosts: MOJANG_HOSTS, resolver: publicResolver, requestImpl, signal: controller.signal,
      onProgress: () => controller.abort(), size: 100,
    }), { code: "CANCELED", message: "request aborted" });
    assert.equal(requests, phase === "pre" ? 0 : 1);
    assert.deepEqual(await readdir(dir), []);
  }
});

test("a stalled body, external deadline and unrelated disconnect stay distinct from user cancellation", async t => {
  const dir = await mkdtemp(join(tmpdir(), "mc-source-interrupt-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const phase of ["idle", "deadline", "reset"]) {
    const stream = new Readable({ read() {} });
    stream.push(Buffer.from("a"));
    const controller = new AbortController();
    const requestImpl = async () => ({ status: 200, headers: {}, stream });
    await assert.rejects(downloadVerified("https://piston-data.mojang.com/test.jar", {
      dest: join(dir, "final.jar"), allowedHosts: MOJANG_HOSTS, resolver: publicResolver,
      requestImpl, signal: controller.signal, idleTimeoutMs: 80,
      onProgress: () => {
        if (phase === "deadline") controller.abort(new DOMException("deadline", "TimeoutError"));
        if (phase === "reset") stream.destroy(Object.assign(new Error("reset"), { code: "ECONNRESET" }));
      },
    }), { code: phase === "reset" ? "ECONNRESET" : "TIMEOUT" });
    assert.equal(stream.destroyed, true);
    assert.deepEqual(await readdir(dir), []);
  }
});
