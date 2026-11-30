#!/usr/bin/env node
// Local-only, out-of-band user EULA consent workflow. Not an HTTP endpoint.
// Never creates or edits eula.txt; requires the user to own that file.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { openDatabase } from '../db/database.js';
import {
  armConsent, recordConsent, consentStatus, CONSENT_PHRASE, EULA_URL,
} from './eula-consent.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));

function usage() {
  console.error(`usage:
  MC001_DATA_DIR=<dataDir> node backend/runtime/eula-consent-cli.mjs arm <instanceId> [--by <name>]
  MC001_DATA_DIR=<dataDir> node backend/runtime/eula-consent-cli.mjs record <instanceId> --nonce <nonce> --by <name> --confirm "${CONSENT_PHRASE}"
  MC001_DATA_DIR=<dataDir> node backend/runtime/eula-consent-cli.mjs confirm <instanceId> [--by <name>]
  MC001_DATA_DIR=<dataDir> node backend/runtime/eula-consent-cli.mjs status <instanceId>`);
}

function parseArgs(argv) {
  const [cmd, instanceId] = argv;
  const opts = {};
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--by') opts.by = argv[++i];
    else if (argv[i] === '--nonce') opts.nonce = argv[++i];
    else if (argv[i] === '--confirm') opts.confirmation = argv[++i];
  }
  return { cmd, instanceId, opts };
}

const { cmd, instanceId, opts } = parseArgs(process.argv.slice(2));
if (!['arm', 'record', 'confirm', 'status'].includes(cmd) || !instanceId) { usage(); process.exit(2); }
const dataDir = process.env.MC001_DATA_DIR;
if (!dataDir) { console.error('MC001_DATA_DIR is required'); process.exit(2); }
const dbFile = path.join(dataDir, 'data', 'mc001.sqlite');
if (!fs.existsSync(dbFile)) { console.error('database not found (daemon must have created it)'); process.exit(2); }
const db = openDatabase(dbFile, MIGRATIONS);
const instance = db.prepare('SELECT id, root_dir FROM instance WHERE id = ? AND deleted_at_ms IS NULL').get(instanceId);
if (!instance) { console.error('instance not found'); db.close(); process.exit(1); }

try {
  if (cmd === 'arm') {
    const armed = armConsent(db, instanceId, { by: opts.by ?? 'user' });
    console.log(JSON.stringify({
      instanceId,
      nonce: armed.nonce,
      phrase: armed.phrase,
      expiresAtMs: armed.expiresAtMs,
      eulaPath: path.join(instance.root_dir, 'eula.txt'),
      note: 'Nonce is valid once. Create/own eula.txt yourself with eula=true; this tool never writes it.',
    }, null, 2));
  } else if (cmd === 'confirm') {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      throw Object.assign(new Error('Run this command in a local Terminal window to confirm personally.'), { code: 'EULA_CONFIRM_TERMINAL_REQUIRED' });
    }
    const eulaPath = path.join(instance.root_dir, 'eula.txt');
    console.log(`Official Minecraft EULA: ${EULA_URL}`);
    console.log(`Save your own eula=true at ${eulaPath} before confirming.`);
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    let confirmation;
    try { confirmation = await terminal.question(`To confirm, type ${CONSENT_PHRASE}: `); }
    finally { terminal.close(); }
    if (confirmation.trim() !== CONSENT_PHRASE) {
      throw Object.assign(new Error('Confirmation was not recorded.'), { code: 'EULA_CONFIRMATION_REQUIRED' });
    }
    const by = opts.by ?? 'user';
    const { nonce } = armConsent(db, instanceId, { by });
    const recorded = recordConsent(db, instanceId, { nonce, confirmation, by, eulaPath });
    console.log(JSON.stringify(recorded, null, 2));
  } else if (cmd === 'record') {
    const recorded = recordConsent(db, instanceId, {
      nonce: opts.nonce,
      confirmation: opts.confirmation,
      by: opts.by ?? 'user',
      eulaPath: path.join(instance.root_dir, 'eula.txt'),
    });
    console.log(JSON.stringify(recorded, null, 2));
  } else {
    console.log(JSON.stringify(consentStatus(db, instanceId), null, 2));
  }
} catch (error) {
  console.error(JSON.stringify({ error: error.code ?? 'ERROR', message: error.message }, null, 2));
  process.exitCode = 1;
} finally {
  db.close();
}
