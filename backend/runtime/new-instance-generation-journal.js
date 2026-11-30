// Round63 durable generation-switch intent journal. Private FS-only primitive:
// exclusive O_NOFOLLOW creation, canonical immutable JSON, fsync file + dirs,
// strict identities. No game-tree rename, no SQLite, no HTTP, no launch.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const PHASES = new Set(['prepared', 'old_moved', 'new_installed', 'db_committed', 'cleanup_done']);
const KEYS = ['schemaVersion', 'instanceId', 'nonce', 'oldGenerationId', 'newGenerationId', 'oldReceiptId', 'newReceiptId', 'phase'];
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0;
const MAX_INTENT_BYTES = 4096;
const MAX_PHASE_BYTES = 4096;
const PHASE_ORDER = ['prepared', 'old_moved', 'new_installed', 'db_committed', 'cleanup_done'];
const PHASE_KEYS = ['schemaVersion', 'instanceId', 'nonce', 'seq', 'previousSha256', 'phase'];
const AUTHORITIES = new WeakMap();

function fail(code, message) { const e = new Error(message); e.code = code; throw e; }
function uuid(v, label) { if (typeof v !== 'string' || !UUID_RE.test(v)) fail('GENERATION_INTENT_INVALID', `${label} UUID 非法`); }
function receipt(v, label) { if (typeof v !== 'string' || !v || v.length > 128) fail('GENERATION_INTENT_INVALID', `${label} 非法`); }
function canonicalize(intent) {
  if (!intent || typeof intent !== 'object' || Array.isArray(intent)) fail('GENERATION_INTENT_INVALID', 'intent 必须是 object');
  for (const k of Object.keys(intent)) if (!KEYS.includes(k)) fail('GENERATION_INTENT_INVALID', `未知字段：${k}`);
  for (const k of KEYS) if (!(k in intent)) fail('GENERATION_INTENT_INVALID', `缺字段：${k}`);
  if (intent.schemaVersion !== 1) fail('GENERATION_INTENT_INVALID', 'schemaVersion 必须 1');
  uuid(intent.instanceId, 'instanceId'); uuid(intent.nonce, 'nonce');
  uuid(intent.oldGenerationId, 'oldGenerationId'); uuid(intent.newGenerationId, 'newGenerationId');
  receipt(intent.oldReceiptId, 'oldReceiptId'); receipt(intent.newReceiptId, 'newReceiptId');
  if (!PHASES.has(intent.phase)) fail('GENERATION_INTENT_INVALID', 'phase 非法');
  const ids = [intent.oldGenerationId, intent.newGenerationId, intent.oldReceiptId, intent.newReceiptId, intent.nonce];
  if (new Set(ids).size !== ids.length) fail('GENERATION_ID_COLLISION', 'generation/receipt/nonce 字段必须 distinct');
  const canonical = {};
  for (const k of KEYS) canonical[k] = intent[k];
  return canonical;
}
function sameIdentity(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.nlink === b.nlink
    && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

async function fsyncDirIdentity(dir) {
  const lst = await fsp.lstat(dir);
  if (!lst.isDirectory() || lst.isSymbolicLink()) fail('GENERATION_JOURNAL_FSYNC_FAILED', '目录不是真实目录');
  let h = null;
  try {
    h = await fsp.open(dir, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | O_NOFOLLOW);
    const st = await h.stat();
    if (!st.isDirectory() || st.dev !== lst.dev || st.ino !== lst.ino || st.mode !== lst.mode) {
      fail('GENERATION_JOURNAL_FSYNC_FAILED', '目录 fd 身份不一致');
    }
    await h.sync();
  } catch (e) {
    if (e?.code === 'GENERATION_JOURNAL_FSYNC_FAILED') throw e;
    fail('GENERATION_JOURNAL_FSYNC_FAILED', '目录 fsync 失败');
  } finally { if (h !== null) { try { await h.close(); } catch { /* ignore */ } } }
}

async function canonicalRoot(journalParent) {
  if (typeof journalParent !== 'string' || !path.isAbsolute(journalParent) || path.normalize(journalParent) !== journalParent || journalParent.includes('\0')) fail('GENERATION_JOURNAL_ROOT_INVALID', 'journalParent 必须是 canonical 绝对路径');
  let st;
  try { st = await fsp.lstat(journalParent); } catch { fail('GENERATION_JOURNAL_ROOT_INVALID', 'journalParent 不存在'); }
  if (!st.isDirectory() || st.isSymbolicLink()) fail('GENERATION_JOURNAL_ROOT_INVALID', 'journalParent 必须是真实目录');
  if ((await fsp.realpath(journalParent)) !== journalParent) fail('GENERATION_JOURNAL_ROOT_INVALID', 'journalParent 必须 canonical');
  return journalParent;
}

export async function persistGenerationIntent({ journalParent, intent } = {}) {
  const parent = await canonicalRoot(journalParent);
  const canonicalIntent = canonicalize(intent);
  if (canonicalIntent.phase !== 'prepared') fail('GENERATION_INTENT_INVALID', '首写 intent phase 必须 prepared');
  const instanceDir = path.join(parent, canonicalIntent.instanceId);
  try { await fsp.mkdir(instanceDir, { mode: 0o700 }); }
  catch (e) { if (e.code !== 'EEXIST') fail('GENERATION_JOURNAL_ROOT_INVALID', '无法创建 instance journal 目录'); }
  const idir = await fsp.lstat(instanceDir);
  if (!idir.isDirectory() || idir.isSymbolicLink() || (await fsp.realpath(instanceDir)) !== instanceDir) fail('GENERATION_INTENT_UNSAFE', 'instance journal 目录不安全');
  const file = path.join(instanceDir, `${canonicalIntent.nonce}.json`);
  let h = null;
  try {
    h = await fsp.open(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
    const body = `${JSON.stringify(canonicalIntent)}\n`;
    const buf = Buffer.from(body, 'utf8');
    let pos = 0;
    while (pos < buf.length) {
      const { bytesWritten } = await h.write(buf, pos, buf.length - pos, pos);
      if (bytesWritten <= 0) fail('GENERATION_INTENT_WRITE_FAILED', 'intent 写入无进展');
      pos += bytesWritten;
    }
    // chmod BEFORE the final fsync so mode 0444 is covered by durable metadata.
    await h.chmod(0o444);
    const afterOpen = await fsp.lstat(file);
    const preFinal = await h.stat();
    if (afterOpen.isSymbolicLink() || !afterOpen.isFile() || afterOpen.dev !== preFinal.dev || afterOpen.ino !== preFinal.ino
      || afterOpen.mode !== preFinal.mode || afterOpen.nlink !== preFinal.nlink || afterOpen.size !== preFinal.size) {
      fail('GENERATION_INTENT_UNSAFE', 'intent lstat-open 身份不一致');
    }
    await h.sync();
    await h.close(); h = null;
    const finalLstat = await fsp.lstat(file);
    if (!finalLstat.isFile() || finalLstat.isSymbolicLink() || finalLstat.nlink !== 1 || (finalLstat.mode & 0o777) !== 0o444
      || finalLstat.dev !== preFinal.dev || finalLstat.ino !== preFinal.ino || finalLstat.size !== preFinal.size
      || finalLstat.mtimeMs !== preFinal.mtimeMs || finalLstat.ctimeMs !== preFinal.ctimeMs) {
      fail('GENERATION_INTENT_UNSAFE', 'intent lstat-post 身份/mode 不一致');
    }
    await fsyncDirIdentity(instanceDir);
    // Always fsync parent: covers a concurrently-created instanceDir and makes
    // the directory entry durable, not only the freshly-created case.
    await fsyncDirIdentity(parent);
    const authority = Object.freeze({});
    const intentSha256 = createHash('sha256').update(body).digest('hex');
    AUTHORITIES.set(authority, {
      instanceId: canonicalIntent.instanceId, nonce: canonicalIntent.nonce, intentSha256,
      intentPath: file, dev: finalLstat.dev, ino: finalLstat.ino,
      mtimeMs: finalLstat.mtimeMs, ctimeMs: finalLstat.ctimeMs,
      latestPhase: 'prepared', latestSha256: intentSha256,
    });
    return Object.freeze({
      status: 'intent_persisted', intentPath: file, instanceId: canonicalIntent.instanceId, nonce: canonicalIntent.nonce,
      intentSha256, phase: canonicalIntent.phase, fsyncFile: true, fsyncDir: true, authority,
      powerLossDurabilityProven: false,
    });
  } catch (error) {
    if (h !== null) { try { await h.close(); } catch { /* ignore */ } }
    if (error?.code === 'EEXIST') throw Object.assign(new Error('intent 已存在且不可覆盖'), { code: 'GENERATION_INTENT_EXISTS' });
    throw error;
  }
}

export async function readGenerationIntent({ journalParent, instanceId, nonce, authority = null } = {}) {
  const parent = await canonicalRoot(journalParent);
  uuid(instanceId, 'instanceId'); uuid(nonce, 'nonce');
  const instanceDir = path.join(parent, instanceId);
  let idir;
  try { idir = await fsp.lstat(instanceDir); } catch { fail('GENERATION_INTENT_NOT_FOUND', 'instance journal 目录不存在'); }
  if (!idir.isDirectory() || idir.isSymbolicLink() || (await fsp.realpath(instanceDir)) !== instanceDir) fail('GENERATION_INTENT_UNSAFE', 'instance journal 目录不安全');
  const file = path.join(instanceDir, `${nonce}.json`);
  let lst;
  try { lst = await fsp.lstat(file); } catch { fail('GENERATION_INTENT_NOT_FOUND', 'intent 不存在'); }
  if (!lst.isFile() || lst.isSymbolicLink() || lst.nlink !== 1 || lst.size <= 0 || lst.size > MAX_INTENT_BYTES || (lst.mode & 0o777) !== 0o444) fail('GENERATION_INTENT_UNSAFE', 'intent 必须是 read-only regular single-link');
  let h = null;
  try {
    h = await fsp.open(file, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const st = await h.stat();
    if (!st.isFile() || st.dev !== lst.dev || st.ino !== lst.ino || st.mode !== lst.mode || st.nlink !== 1 || st.size !== lst.size
      || st.mtimeMs !== lst.mtimeMs || st.ctimeMs !== lst.ctimeMs) fail('GENERATION_INTENT_UNSAFE', 'intent lstat-open 身份不一致');
    const buf = Buffer.allocUnsafe(st.size); let pos = 0;
    while (pos < st.size) { const { bytesRead } = await h.read(buf, pos, st.size - pos, pos); if (bytesRead <= 0) fail('GENERATION_INTENT_UNSAFE', 'intent 读取 EOF'); pos += bytesRead; }
    const post = await h.stat();
    if (!sameIdentity(post, st)) fail('GENERATION_INTENT_UNSAFE', 'intent 读取期间变化');
    await h.close(); h = null;
    const postLstat = await fsp.lstat(file);
    if (!postLstat.isFile() || postLstat.isSymbolicLink() || !sameIdentity(postLstat, post)) fail('GENERATION_INTENT_UNSAFE', 'intent lstat-post 身份不一致');
    const text = buf.toString('utf8');
    let parsed;
    try { parsed = JSON.parse(text); } catch { fail('GENERATION_INTENT_NOT_CANONICAL', 'intent 不是合法 JSON'); }
    const canonicalIntent = canonicalize(parsed);
    if (canonicalIntent.instanceId !== instanceId || canonicalIntent.nonce !== nonce || canonicalIntent.phase !== 'prepared') {
      fail('GENERATION_INTENT_NOT_CANONICAL', 'initial intent 文件名、父目录或初始阶段不匹配');
    }
    if (text !== `${JSON.stringify(canonicalIntent)}\n`) fail('GENERATION_INTENT_NOT_CANONICAL', 'intent bytes 非 canonical');
    const intentSha256 = createHash('sha256').update(text).digest('hex');
    let durableAuthority = false;
    if (authority !== null) {
      const meta = AUTHORITIES.get(authority);
      if (!meta || meta.instanceId !== canonicalIntent.instanceId || meta.nonce !== canonicalIntent.nonce
        || meta.intentSha256 !== intentSha256 || meta.intentPath !== file
        || meta.dev !== postLstat.dev || meta.ino !== postLstat.ino
        || meta.mtimeMs !== postLstat.mtimeMs || meta.ctimeMs !== postLstat.ctimeMs) {
        fail('GENERATION_JOURNAL_AUTHORITY_INVALID', 'authority 绑定的 path/dev/ino/timestamps 不匹配');
      }
      durableAuthority = true;
    }
    return Object.freeze({
      status: durableAuthority ? 'intent_read_durable' : 'intent_observed',
      intent: Object.freeze(canonicalIntent), intentPath: file, intentSha256, phase: canonicalIntent.phase,
      durableAuthority, fsyncAuthority: durableAuthority, powerLossDurabilityProven: false,
      durabilityWarning: durableAuthority ? null : 'DISK_COPY_WITHOUT_PERSIST_FSYNC_AUTHORITY',
    });
  } finally { if (h !== null) { try { await h.close(); } catch { /* ignore */ } } }
}


function canonicalPhaseRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) fail('GENERATION_PHASE_INVALID', 'phase record 必须是 object');
  for (const k of Object.keys(record)) if (!PHASE_KEYS.includes(k)) fail('GENERATION_PHASE_INVALID', `未知字段：${k}`);
  for (const k of PHASE_KEYS) if (!(k in record)) fail('GENERATION_PHASE_INVALID', `缺字段：${k}`);
  if (record.schemaVersion !== 1) fail('GENERATION_PHASE_INVALID', 'schemaVersion 必须 1');
  uuid(record.instanceId, 'phase.instanceId'); uuid(record.nonce, 'phase.nonce');
  if (!Number.isInteger(record.seq) || record.seq < 1 || record.seq > PHASE_ORDER.length - 1) fail('GENERATION_PHASE_INVALID', 'seq 非法');
  if (typeof record.previousSha256 !== 'string' || !SHA_RE.test(record.previousSha256)) fail('GENERATION_PHASE_INVALID', 'previousSha256 非法');
  if (!PHASE_ORDER.includes(record.phase) || record.phase === 'prepared') fail('GENERATION_PHASE_INVALID', 'phase 非法');
  const canonical = {};
  for (const k of PHASE_KEYS) canonical[k] = record[k];
  return canonical;
}

async function readPhaseFile(file, instanceId, nonce) {
  let lst;
  try { lst = await fsp.lstat(file); } catch { fail('GENERATION_PHASE_UNSAFE', 'phase record 不存在'); }
  if (!lst.isFile() || lst.isSymbolicLink() || lst.nlink !== 1 || lst.size <= 0 || lst.size > MAX_PHASE_BYTES || (lst.mode & 0o777) !== 0o444) fail('GENERATION_PHASE_UNSAFE', 'phase record 必须 read-only regular single-link');
  let h = null;
  try {
    h = await fsp.open(file, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const st = await h.stat();
    if (!st.isFile() || !sameIdentity(st, lst)) fail('GENERATION_PHASE_UNSAFE', 'phase lstat-open 身份不一致');
    const buf = Buffer.allocUnsafe(st.size); let pos = 0;
    while (pos < st.size) { const { bytesRead } = await h.read(buf, pos, st.size - pos, pos); if (bytesRead <= 0) fail('GENERATION_PHASE_UNSAFE', 'phase 读取 EOF'); pos += bytesRead; }
    const post = await h.stat();
    if (!sameIdentity(post, st)) fail('GENERATION_PHASE_UNSAFE', 'phase 读取期间变化');
    await h.close(); h = null;
    const postLstat = await fsp.lstat(file);
    if (!postLstat.isFile() || postLstat.isSymbolicLink() || !sameIdentity(postLstat, post)) fail('GENERATION_PHASE_UNSAFE', 'phase lstat-post 身份不一致');
    const text = buf.toString('utf8');
    let parsed;
    try { parsed = JSON.parse(text); } catch { fail('GENERATION_PHASE_NOT_CANONICAL', 'phase 不是 JSON'); }
    const canonical = canonicalPhaseRecord(parsed);
    if (canonical.instanceId !== instanceId || canonical.nonce !== nonce) fail('GENERATION_PHASE_IDENTITY_MISMATCH', 'phase 不属于该 journal');
    if (text !== `${JSON.stringify(canonical)}\n`) fail('GENERATION_PHASE_NOT_CANONICAL', 'phase bytes 非 canonical');
    return { canonical, sha256: createHash('sha256').update(text).digest('hex') };
  } finally { if (h !== null) { try { await h.close(); } catch { /* ignore */ } } }
}

async function collectPhaseState({ journalParent, instanceId, nonce, authority = null }) {
  const parent = await canonicalRoot(journalParent);
  uuid(instanceId, 'instanceId'); uuid(nonce, 'nonce');
  const initial = await readGenerationIntent({ journalParent: parent, instanceId, nonce, authority });
  const instanceDir = path.join(parent, instanceId);
  const entries = await fsp.readdir(instanceDir, { withFileTypes: true });
  const prefix = `${nonce}.phase-`;
  const phaseFiles = [];
  for (const e of entries) {
    if (e.name === `${nonce}.json`) continue;
    // Exact ancillary pre-first-write evidence is not a phase record; it is
    // validated by the dedicated reader, never treated as intent/phase here.
    if (e.name === `${nonce}.pre-first-write.json`) continue;
    if (!e.name.startsWith(prefix) || !e.name.endsWith('.json')) fail('GENERATION_PHASE_UNSAFE', `journal 目录含未知条目：${e.name}`);
    const m = /^(.+)\.phase-(\d+)\.json$/.exec(e.name);
    if (!m || m[1] !== nonce) fail('GENERATION_PHASE_UNSAFE', 'phase 文件名非法');
    phaseFiles.push({ seq: Number(m[2]), name: e.name });
    if (e.name !== `${nonce}.phase-${Number(m[2])}.json`) fail('GENERATION_PHASE_UNSAFE', 'phase 文件名非规范');
  }
  phaseFiles.sort((a, b) => a.seq - b.seq);
  const phases = [];
  let previous = initial.intentSha256;
  for (let i = 0; i < phaseFiles.length; i++) {
    const pf = phaseFiles[i];
    if (pf.seq !== i + 1) fail('GENERATION_PHASE_SEQUENCE_GAP', 'phase seq 不连续');
    const file = path.join(instanceDir, pf.name);
    const rec = await readPhaseFile(file, instanceId, nonce);
    if (rec.canonical.seq !== pf.seq) fail('GENERATION_PHASE_SEQUENCE_GAP', 'phase seq 与文件名不一致');
    if (rec.canonical.previousSha256 !== previous) fail('GENERATION_PHASE_PREVIOUS_MISMATCH', 'previousSha256 链断裂');
    const expectedPhase = PHASE_ORDER[i + 1];
    if (rec.canonical.phase !== expectedPhase) fail('GENERATION_PHASE_ORDER_INVALID', `phase 必须是 ${expectedPhase}`);
    phases.push({ ...rec.canonical, sha256: rec.sha256, path: file });
    previous = rec.sha256;
  }
  return { parent, initial, phases, latestSha256: previous, latestPhase: phases.length ? phases[phases.length - 1].phase : initial.intent.phase };
}

export async function readGenerationPhases({ journalParent, instanceId, nonce, authority = null } = {}) {
  const state = await collectPhaseState({ journalParent, instanceId, nonce, authority });
  return Object.freeze({
    status: 'phase_observations',
    intent: state.initial.intent,
    intentSha256: state.initial.intentSha256,
    initialDurability: state.initial.durableAuthority === true,
    phases: Object.freeze(state.phases.map((p) => Object.freeze({ seq: p.seq, phase: p.phase, previousSha256: p.previousSha256, sha256: p.sha256, path: p.path }))),
    latestPhase: state.latestPhase,
    observedOnly: true,
    authorization: false,
    publicationAuthorized: false,
    powerLossDurabilityProven: false,
  });
}

export async function appendGenerationPhase({ journalParent, instanceId, nonce, phase, authority } = {}) {
  if (!authority || typeof authority !== 'object') fail('GENERATION_JOURNAL_AUTHORITY_REQUIRED', 'append 需要同一进程 persist/fsync authority');
  if (!PHASE_ORDER.includes(phase) || phase === 'prepared') fail('GENERATION_PHASE_INVALID', 'phase 非法');
  const state = await collectPhaseState({ journalParent, instanceId, nonce, authority });
  if (state.initial.durableAuthority !== true) fail('GENERATION_JOURNAL_AUTHORITY_REQUIRED', 'initial intent 无 durable authority');
  const currentIndex = PHASE_ORDER.indexOf(state.latestPhase);
  const targetIndex = PHASE_ORDER.indexOf(phase);
  const anchor = AUTHORITIES.get(authority);
  if (anchor.latestPhase !== state.latestPhase || anchor.latestSha256 !== state.latestSha256) {
    fail('GENERATION_PHASE_CHAIN_DRIFT', 'phase 链与同进程已同步状态不一致，拒绝继续追加');
  }
  if (targetIndex <= currentIndex) fail('GENERATION_PHASE_REGRESSION', 'phase 不能回退/重复');
  if (targetIndex !== currentIndex + 1) fail('GENERATION_PHASE_SKIP', 'phase 必须逐次追加');
  const seq = targetIndex;
  const record = { schemaVersion: 1, instanceId, nonce, seq, previousSha256: state.latestSha256, phase };
  const canonical = canonicalPhaseRecord(record);
  const instanceDir = path.join(state.parent, instanceId);
  const file = path.join(instanceDir, `${nonce}.phase-${seq}.json`);
  let h = null;
  try {
    h = await fsp.open(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
    const body = `${JSON.stringify(canonical)}\n`; const buf = Buffer.from(body, 'utf8');
    let pos = 0;
    while (pos < buf.length) { const { bytesWritten } = await h.write(buf, pos, buf.length - pos, pos); if (bytesWritten <= 0) fail('GENERATION_PHASE_WRITE_FAILED', 'phase 写入无进展'); pos += bytesWritten; }
    await h.chmod(0o444);
    const afterOpen = await fsp.lstat(file); const preFinal = await h.stat();
    if (afterOpen.isSymbolicLink() || !afterOpen.isFile() || afterOpen.dev !== preFinal.dev || afterOpen.ino !== preFinal.ino || afterOpen.mode !== preFinal.mode) fail('GENERATION_PHASE_UNSAFE', 'phase lstat-open 身份不一致');
    await h.sync(); await h.close(); h = null;
    const finalLstat = await fsp.lstat(file);
    if (!finalLstat.isFile() || finalLstat.isSymbolicLink() || finalLstat.nlink !== 1 || (finalLstat.mode & 0o777) !== 0o444
      || finalLstat.dev !== preFinal.dev || finalLstat.ino !== preFinal.ino || finalLstat.size !== preFinal.size
      || finalLstat.mtimeMs !== preFinal.mtimeMs || finalLstat.ctimeMs !== preFinal.ctimeMs) fail('GENERATION_PHASE_UNSAFE', 'phase lstat-post 身份/mode 不一致');
    await fsyncDirIdentity(instanceDir); await fsyncDirIdentity(state.parent);
    const phaseSha256 = createHash('sha256').update(body).digest('hex');
    anchor.latestPhase = phase;
    anchor.latestSha256 = phaseSha256;
    return Object.freeze({
      status: 'phase_persisted', seq, phase, previousSha256: state.latestSha256,
      phaseSha256, phasePath: file,
      fsyncFile: true, fsyncDir: true, authorization: false, publicationAuthorized: false,
      powerLossDurabilityProven: false,
    });
  } catch (error) {
    if (h !== null) { try { await h.close(); } catch { /* ignore */ } }
    if (error?.code === 'EEXIST') throw Object.assign(new Error('phase record 已存在且不可覆盖'), { code: 'GENERATION_PHASE_EXISTS' });
    throw error;
  }
}
