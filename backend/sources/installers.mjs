/**
 * Forge/NeoForge installer staging (download + verify only).
 *
 * We deliberately do NOT execute installers. This module supports a
 * download-only operation behind an explicit trust flag and writes metadata;
 * any failure removes the temp metadata and leaves no "installed" claim.
 */

import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { downloadArtifact } from "./download.mjs";

export class InstallerError extends Error {
  constructor(code, message, detail = undefined) {
    super(message);
    this.name = "InstallerError";
    this.code = code;
    this.detail = detail;
  }
}

export async function stageInstaller({
  artifact,
  instanceRoot,
  cacheRoot,
  downloadsRoot,
  downloadImpl = downloadArtifact,
  signal = undefined,
  progress = undefined,
}) {
  if (!artifact?.url) throw new InstallerError("INSTALLER_ARTIFACT_MISSING", "installer artifact missing");
  progress?.({ phase: "download", done: 0, total: artifact.size || 0, bytes: 0 });
  const downloaded = await downloadImpl({
    artifact, cacheRoot, downloadsRoot, signal,
    onProgress: (bytes, total) => progress?.({
      phase: "download", done: bytes, total: total || artifact.size || 0, bytes,
    }),
  });
  if (!downloaded.verified || !downloaded.sha256) {
    throw new InstallerError("INSTALLER_HASH_MISSING", "installer download was not verified");
  }
  const meta = {
    schemaVersion: 1,
    status: "staged-not-executed",
    source: artifact.source,
    installer: {
      url: downloaded.finalUrl,
      fileName: artifact.fileName ?? null,
      sha256: downloaded.sha256,
      size: downloaded.size,
      upstreamHashes: artifact.hashes ?? {},
      cachePath: downloaded.cachePath ?? null,
      license: artifact.license ?? null,
    },
    executable: false,
    note: "installer downloaded/verified but not executed; loader install requires explicit user trust and a separate confirmed installer flow",
    stagedAt: new Date().toISOString(),
  };
  const path = join(instanceRoot, ".mc-installer.json");
  const tmp = `${path}.partial-${process.pid}-${Date.now()}`;
  try {
    await mkdir(instanceRoot, { recursive: true, mode: 0o700 });
    await writeFile(tmp, JSON.stringify(meta, null, 2) + "\n", { mode: 0o644 });
    await rename(tmp, path);
    return { metadata: meta, metadataPath: path };
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {});
    throw new InstallerError("INSTALLER_STAGE_FAILED", e.message);
  }
}
