#!/usr/bin/env node
// Deterministic vendor-copy sync for the candidate package. The detached
// candidate modules remain the source of truth; this script only mirrors them
// into the packaged lib directory. Pinned transport is candidate-owned (real
// Node module) and is intentionally not copied from tests.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const PKG = path.resolve(HERE, '..');
const copies = [
  ['dsh-panel-enrollment/host-enrollment.mjs', 'lib/enrollment.mjs'],
  ['dsh-panel-enrollment/panel-redeem-bridge.mjs', 'lib/redeem-bridge.mjs'],
  ['dsh-panel-enrollment/sidebar-dto-adapter.mjs', 'lib/sidebar-dto.mjs'],
];
const CANDIDATE_GRANT_KEY = 'mc-tools-candidate/panel-grant';
const SOURCE_GRANT_KEY = 'mc-tools/panel-grant';
const check = process.argv.includes('--check');
let changed = 0;
for (const [from, to] of copies) {
  const source = fs.readFileSync(path.join(REPO, from), 'utf8');
  // Deterministic package-namespaced key transform; exactly one constant per package.
  let expected = source.split(SOURCE_GRANT_KEY).join(CANDIDATE_GRANT_KEY);
  // The vendor source's JSDoc still names the active key's credentialKey args;
  // rewrite that stale candidate-facing comment to the package-owned key.
  expected = expected.split("production should pass credentialKey('mc-tools','panel-grant')")
    .join("production must pass credentialKey('mc-tools-candidate','panel-grant') for exactly this package-owned key");
  const target = path.join(PKG, to);
  const current = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null;
  if (current === expected) continue;
  if (check) { console.error(`OUT_OF_SYNC ${to}`); process.exitCode = 1; continue; }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, expected, { mode: 0o644 });
  console.log(`synced ${to}`);
  changed += 1;
}
if (check && process.exitCode !== 1) console.log('vendor copies in sync');
else if (!check) console.log(`done (${changed} updated)`);
