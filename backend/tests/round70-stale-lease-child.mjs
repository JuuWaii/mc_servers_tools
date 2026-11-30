// Round70 test-only child: acquire one real SQLite instance operation lock,
// emit exact READY pid, then wait to be SIGKILLed by the parent.
import { execFileSync } from 'node:child_process';
import { openDatabase } from '../db/database.js';
import { InstanceLocks } from '../runtime/instance-locks.js';
import { fileURLToPath } from 'node:url';

const dbPath = process.env.R70_DB;
const instanceId = process.env.R70_INSTANCE_ID;
if (!dbPath || !instanceId) { process.stderr.write('missing env\n'); process.exit(2); }
const db = openDatabase(dbPath, fileURLToPath(new URL('../db/migrations/', import.meta.url)));
const locks = new InstanceLocks({ db, bootId: `r70-child-${process.pid}` });
const handle = await locks.acquire(instanceId, { purpose: 'core-write', operationId: 'r70-child-lock' });
const startText = execFileSync('ps', ['-p', String(process.pid), '-o', 'lstart='], { encoding: 'utf8' }).trim();
process.stdout.write(`R70_READY ${JSON.stringify({ pid: process.pid, instanceId, token: handle.ownerToken, startText })}\n`);
setInterval(() => {}, 1000);
