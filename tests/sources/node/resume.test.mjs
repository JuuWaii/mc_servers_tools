import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { downloadVerified } from "../../../backend/sources/http.mjs";

const FULL = Buffer.from("0123456789");
const FULL_HASH = createHash("sha256").update(FULL).digest("hex");

test("byte-range resume continues a failed download and verifies full hash", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mc-resume-"));
  try {
    const partialPath = join(dir, "partial.bin");
    const dest = join(dir, "final.bin");
    const base = {
      dest,
      allowedHosts: ["piston-data.mojang.com"],
      resolver: async () => [{ address: "93.184.216.34", family: 4 }],
      hashes: { sha256: FULL_HASH },
      size: FULL.length,
      partialPath,
      keepPartial: true,
    };
    let first = true;
    const requestImpl = async (_url, opts) => {
      if (first) {
        first = false;
        return {
          status: 200,
          headers: { "content-length": String(FULL.length) },
          stream: (async function* () {
            yield FULL.subarray(0, 5);
            throw Object.assign(new Error("reset"), { code: "NETWORK_ERROR" });
          })(),
        };
      }
      assert.equal(opts.headers.range, "bytes=5-");
      return {
        status: 206,
        headers: {
          "content-range": `bytes 5-${FULL.length - 1}/${FULL.length}`,
          "content-length": String(FULL.length - 5),
        },
        stream: (async function* () { yield FULL.subarray(5); })(),
      };
    };
    await assert.rejects(
      downloadVerified("https://piston-data.mojang.com/x.jar", { ...base, requestImpl }),
      (e) => e.code === "NETWORK_ERROR" && e.partialBytes === 5
    );
    assert.equal((await stat(partialPath)).size, 5);
    const result = await downloadVerified(
      "https://piston-data.mojang.com/x.jar",
      { ...base, requestImpl, resumeFrom: { path: partialPath, bytes: 5 } }
    );
    assert.equal(result.ok, true);
    assert.equal(result.resumedFrom, 5);
    assert.deepEqual(await readFile(dest), FULL);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
