import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { ERRORS } from '../core/errors.js';

const TTL = 15 * 60_000;
const MiB = 1024 ** 2;
const hash = value => createHash('sha256').update(value).digest();
const unavailable = () => ERRORS.NOT_FOUND('领取码无效或已失效，请向服主索取新码。');
const changed = () => ERRORS.CONFLICT('无法确认当前客户端包与预览一致，请重新检查后再分享。');
const validVersion = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function parseCode(body) {
  if (Object.keys(body).length !== 1 || typeof body.code !== 'string' ||
      !/^[a-fA-F0-9pP -]{27,64}$/.test(body.code)) throw unavailable();
  const code = body.code.replace(/[ -]/g, '').toUpperCase();
  if (!/^BP1[A-F0-9]{24}$/.test(code)) throw unavailable();
  return hash(code);
}

// One daemon, no bearer sessions or persisted grants. The store owns a
// bounded copy, not a pathname, an export callback or a client upload.
export class PackShares {
  #entries = new Map();
  #instances;
  #now;
  #attempts = 0;
  #resetAt = 0;

  constructor(instances, now = Date.now) {
    this.#instances = instances;
    this.#now = now;
  }

  #current(instanceId) {
    const row = this.#instances.get(instanceId);
    return row?.id === instanceId && row.deletedAtMs == null && Number.isSafeInteger(row.createdAtMs)
      ? row.createdAtMs : null;
  }

  target(instanceId) {
    const createdAtMs = this.#current(instanceId);
    if (createdAtMs === null) throw ERRORS.INSTANCE_NOT_FOUND();
    return { instanceId, createdAtMs };
  }

  #drop(id) {
    const grant = this.#entries.get(id);
    if (!grant) return;
    clearTimeout(grant.timer);
    this.#entries.delete(id);
  }

  #expire(id) {
    return setTimeout(() => this.#drop(id), TTL).unref();
  }

  #prune(now, checkTargets = false) {
    for (const [id, grant] of this.#entries) {
      if (!grant.digest) continue; // consumed, still charged while sending
      if (now >= grant.item.expiresAtMs ||
          (checkTargets && this.#current(grant.instanceId) !== grant.createdAtMs)) this.#drop(id);
    }
  }

  #capacity(size) {
    this.#prune(this.#now(), true);
    let total = size;
    for (const grant of this.#entries.values()) total += grant.item.size;
    if (this.#entries.size >= 8 || total > 8 * MiB) {
      throw ERRORS.RATE_LIMITED('分享数量或容量已达上限，请撤销闲置分享或稍后重试。');
    }
  }

  plan(instanceId, body) {
    if (Object.keys(body).length !== 2 || body.confirm !== true || !validVersion(body.versionId)) {
      throw ERRORS.BAD_REQUEST('请核对客户端包版本并确认分享。');
    }
    const target = this.target(instanceId);
    this.#capacity(1);
    return { ...target, versionId: body.versionId };
  }

  issue({ instanceId, createdAtMs, versionId }, { preview, archive }) {
    if (!validVersion(versionId)) throw changed();
    // Only a failed live check on this same instance can be retried against
    // the reviewed version. Never forward the verifier's free-form context.
    if (preview?.ready === false && preview.versionId === undefined && archive === undefined &&
        this.#current(instanceId) === createdAtMs) {
      if (preview.code === 'NETWORK') {
        throw ERRORS.CONFLICT('清单核对超时或暂时无法核对 Modrinth 记录。未生成领取码，请检查网络后重试。', { code: 'NETWORK' });
      }
      if (preview.code === 'BUSY') {
        throw ERRORS.CONFLICT('已有客户端包正在核对。未生成领取码，请稍后重试。', { code: 'BUSY' });
      }
    }
    if (preview?.ready !== true || preview.versionId !== versionId ||
        !Buffer.isBuffer(archive) || !archive.length) throw changed();
    if (archive.length > 4 * MiB) throw ERRORS.PAYLOAD_TOO_LARGE('单份分享不能超过 4 MiB。');
    this.#capacity(archive.length);
    if (this.#current(instanceId) !== createdAtMs) throw changed();
    const frozen = Buffer.alloc(archive.length);
    archive.copy(frozen);
    const id = randomBytes(16).toString('hex');
    const secret = randomBytes(12).toString('hex').toUpperCase();
    const now = this.#now();
    const item = Object.freeze({ id, versionId, createdAtMs: now, expiresAtMs: now + TTL,
      size: frozen.length, sha256: hash(frozen).toString('hex') });
    this.#entries.set(id, { instanceId, createdAtMs, item, archive: frozen,
      digest: hash('BP1' + secret), timer: this.#expire(id) });
    return { code: 'BP1-' + secret.match(/.{4}/g).join('-'), item };
  }

  list(instanceId) {
    const { createdAtMs } = this.target(instanceId);
    this.#prune(this.#now());
    const items = [];
    for (const [id, grant] of this.#entries) {
      if (!grant.digest || grant.instanceId !== instanceId) continue;
      if (grant.createdAtMs !== createdAtMs) this.#drop(id);
      else items.push(grant.item);
    }
    return { items };
  }

  withdraw(instanceId, id) {
    const grant = this.#entries.get(id);
    if (grant?.digest && grant.instanceId === instanceId) this.#drop(id);
  }

  revoke(instanceId, id) {
    if (!this.list(instanceId).items.some(item => item.id === id)) throw ERRORS.NOT_FOUND('分享不存在或已失效。');
    this.#drop(id);
    return { revoked: true };
  }

  forget(instanceId) {
    for (const id of this.#entries.keys()) this.withdraw(instanceId, id);
  }

  redeem(body) {
    // Independent of pairing, watch and administrator authentication.
    const now = this.#now();
    if (now >= this.#resetAt) {
      this.#resetAt = now + 60_000;
      this.#attempts = 0;
    }
    if (this.#attempts >= 60) throw ERRORS.RATE_LIMITED('领取请求过多，请稍后重试。');
    this.#attempts++;
    const digest = parseCode(body);
    this.#prune(now);
    for (const [id, grant] of this.#entries) {
      if (!grant.digest || !timingSafeEqual(digest, grant.digest)) continue;
      if (this.#current(grant.instanceId) !== grant.createdAtMs) {
        this.#drop(id);
        throw unavailable();
      }
      // Consume before writing any headers. Never roll back a partial or
      // failed download. Keep its quota until the response drains or closes.
      grant.digest = null;
      clearTimeout(grant.timer);
      return { item: grant.item, archive: grant.archive, release: () => this.#drop(id) };
    }
    throw unavailable();
  }

  close() {
    for (const id of this.#entries.keys()) this.#drop(id);
  }
}
