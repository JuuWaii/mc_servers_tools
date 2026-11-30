import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { InstallerError, stageInstaller } from "../../../backend/sources/installers.mjs";

const artifact = {
  source: "forge",
  url: "https://maven.minecraftforge.net/example-installer.jar",
  fileName: "forge-installer.jar",
  hashes: { sha1: "a".repeat(40) },
  license: { spdx: "LGPL-2.1-only" },
};

test("installer download-only writes staged-not-executed metadata", async () => {
  const root = await mkdtemp(join(tmpdir(), "mc-installer-"));
  try {
    const instanceRoot = join(root, "instance");
    const fakeDownload = async ({ artifact: a, cacheRoot, downloadsRoot }) => ({
      verified: true,
      sha256: "b".repeat(64),
      size: 123,
      finalUrl: a.url,
      cachePath: join(cacheRoot, "b".repeat(64), "blob"),
      downloadsRoot,
    });
    const res = await stageInstaller({
      artifact,
      instanceRoot,
      cacheRoot: join(root, "cache", "artifacts"),
      downloadsRoot: join(root, "cache", "downloads"),
      downloadImpl: fakeDownload,
    });
    assert.equal(res.metadata.status, "staged-not-executed");
    assert.equal(res.metadata.executable, false);
    assert.equal(res.metadata.installer.sha256, "b".repeat(64));
    const saved = JSON.parse(await readFile(join(instanceRoot, ".mc-installer.json"), "utf8"));
    assert.equal(saved.installer.fileName, "forge-installer.jar");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("installer failure leaves no staged metadata", async () => {
  const root = await mkdtemp(join(tmpdir(), "mc-installer-"));
  try {
    const instanceRoot = join(root, "instance");
    const fakeDownload = async () => {
      throw new InstallerError("DOWNLOAD_FAILED", "simulated installer download failure");
    };
    await assert.rejects(
      stageInstaller({
        artifact, instanceRoot,
        cacheRoot: join(root, "cache", "artifacts"),
        downloadsRoot: join(root, "cache", "downloads"),
        downloadImpl: fakeDownload,
      }),
      (e) => e.code === "DOWNLOAD_FAILED"
    );
    await assert.rejects(stat(join(instanceRoot, ".mc-installer.json")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
