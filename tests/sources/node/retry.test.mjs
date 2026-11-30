import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { downloadArtifact } from "../../../backend/sources/download.mjs";
import { removeCached } from "../../../backend/sources/cache.mjs";

test("download retries transient network failure and records attempts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mc-retry-"));
  let sha256;
  try {
    const body = "retry-body";
    sha256 = createHash("sha256").update(body).digest("hex");
    const artifact = {
      source: "mojang",
      url: "https://piston-data.mojang.com/x.jar",
      size: body.length,
      hashes: { sha256 },
      license: { spdx: "LicenseRef-Minecraft-EULA" },
    };
    const calls = [];
    const downloadImpl = async (_url, opts) => {
      calls.push(opts);
      if (calls.length === 1) {
        throw Object.assign(new Error("transient reset"), { code: "NETWORK_ERROR" });
      }
      await writeFile(opts.dest, body);
      return {
        ok: true, verified: true, dest: opts.dest, size: body.length,
        hashes: { sha256 }, finalUrl: artifact.url, chain: [artifact.url], verifiedAt: "now",
      };
    };
    const result = await downloadArtifact({
      artifact,
      cacheRoot: join(dir, "cache", "artifacts"),
      downloadsRoot: join(dir, "cache", "downloads"),
      retries: 1,
      retryDelayMs: 1,
      downloadImpl,
    });
    assert.equal(result.attempts, 2);
    assert.equal(result.sha256, sha256);
    assert.equal(await readFile(result.cachePath, "utf8"), body);
  } finally {
    await removeCached(join(dir, "cache", "artifacts"), sha256).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});

test("download does not retry hash mismatch", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mc-retry-"));
  try {
    let calls = 0;
    const artifact = {
      source: "mojang",
      url: "https://piston-data.mojang.com/x.jar",
      size: 3,
      hashes: { sha256: "0".repeat(64) },
    };
    const downloadImpl = async () => {
      calls += 1;
      throw Object.assign(new Error("hash mismatch"), { code: "HASH_MISMATCH" });
    };
    await assert.rejects(
      downloadArtifact({
        artifact, cacheRoot: join(dir, "cache", "artifacts"),
        downloadsRoot: join(dir, "cache", "downloads"), retries: 3, downloadImpl,
      }),
      (e) => e.code === "HASH_MISMATCH"
    );
    assert.equal(calls, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
