#!/usr/bin/env node
/**
 * Small CLI for manual verification / QA evidence (not the HTTP API).
 *
 *   node backend/sources/cli.mjs resolve mojang 26.3
 *   node backend/sources/cli.mjs resolve paper 26.3 --download
 *   node backend/sources/cli.mjs resolve fabric 26.3
 *   node backend/sources/cli.mjs resolve purpur latest
 *
 * `--download` writes into <cwd>/.local/sources/cache/{artifacts,downloads}.
 * It never executes a JAR or touches the EULA.
 */

import { join } from "node:path";
import process from "node:process";

import { resolveComponent } from "./index.mjs";
import { downloadResolved } from "./download.mjs";

function parse(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--download") args.download = true;
    else if (a === "--cache") args.cache = argv[++i];
    else if (a === "--help" || a === "-h") args.help = true;
    else args._.push(a);
  }
  return args;
}

function usage() {
  console.error(`usage: node backend/sources/cli.mjs resolve <mojang|paper|fabric|purpur> [gameVersion] [--download] [--cache dir]`);
}

async function main() {
  const args = parse(process.argv.slice(2));
  if (args.help || args._.length === 0) {
    usage();
    return 0;
  }
  const [cmd, source, gameVersion = "latest"] = args._;
  if (cmd !== "resolve") {
    usage();
    return 2;
  }
  const resolved = await resolveComponent({ source, gameVersion });
  let out = resolved;
  if (args.download) {
    const base = args.cache || join(process.cwd(), ".local", "sources", "cache");
    out = await downloadResolved(resolved, {
      cacheRoot: join(base, "artifacts"),
      downloadsRoot: join(base, "downloads"),
    });
  }
  console.log(JSON.stringify(out, null, 2));
  return 0;
}

try {
  const code = await main();
  process.exitCode = code;
} catch (e) {
  console.error(JSON.stringify({
    ok: false,
    code: e.code || "ERROR",
    message: e.message,
    detail: e.detail,
  }, null, 2));
  process.exitCode = 2;
}
