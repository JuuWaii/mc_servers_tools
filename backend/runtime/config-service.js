// R3/R11 config/files: sandboxed browse + text read/write with format validation,
// ETag conflict detection, sensitive redaction, alias protection and atomic save.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ERRORS } from '../core/errors.js';
import { resolveInside } from './isolation.js';
import { parsePropertiesBlocks, serializeBlocks, unescapeJava } from './java-properties.js';
import { describeServerProperties, applyServerProperties, applyServerPort } from './server-properties-editor.js';
import { managedServerProperties } from './managed-server-properties.js';
import { InstancePortRepository } from '../db/instance-port-repository.js';
import { assertPortStopped, holdTargetPort, commitPortChange, recoverPortChange } from './instance-port-transaction.js';
export { parseJavaProperties, parseJavaPropertiesDetailed, unescapeJava } from './java-properties.js';
import { CONFIG_MASK as MASK, SENSITIVE_CONFIG_KEY as SENSITIVE, STRUCTURED_TEXT_EXTENSIONS, maskStructuredConfig, restoreStructuredConfig } from './config-structured-text.js';

// Only formats with implemented redaction are exposed for read/write.
const EDITABLE_EXT = new Set(['.properties', '.json', ...STRUCTURED_TEXT_EXTENSIONS]);
const MAX_READ = 1024 * 1024;
const MAX_WRITE = 1024 * 1024;
const SERVER_PROPERTIES = 'server.properties';
const MISSING_PROPERTIES_ETAG = '"mc001-server-properties-missing"';

function etagFor(bytes) {
  return `"sha256-${crypto.createHash('sha256').update(bytes).digest('hex')}"`;
}

function portEditEtag(instance, fileEtag) {
  return etagFor(JSON.stringify([instance.id, instance.port, fileEtag]));
}

// Format only the masked/restored object. Never splice untrusted source text
// into the output, even when retaining the original file's line endings.
function formatJson(value, source) {
  const newline = source.match(/\r\n|\r|\n/)?.[0] ?? '\n';
  const tail = source.match(/(?:\r\n|\r|\n)$/)?.[0] ?? '';
  return JSON.stringify(value, null, 2).replaceAll('\n', newline) + tail;
}

function allowedConfigPath(relative) {
  return relative === 'server.properties' || /^(?:config|plugins|mods)\//.test(relative);
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.nlink === b.nlink;
}

function readConfigBytes(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1) throw ERRORS.FORBIDDEN('配置文件必须是普通文件且无硬链接别名');
  if (stat.size > MAX_READ) throw ERRORS.PAYLOAD_TOO_LARGE('文件超过 1 MiB 文本上限');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const opened = fs.fstatSync(fd);
    if (!sameFile(stat, opened) || opened.size !== stat.size) throw ERRORS.PRECONDITION_FAILED('配置文件在读取期间变化');
    const buffer = Buffer.allocUnsafe(opened.size + 1);
    let count = 0;
    while (count < buffer.length) {
      const n = fs.readSync(fd, buffer, count, buffer.length - count, count);
      if (!n) break;
      count += n;
    }
    if (count > MAX_READ) throw ERRORS.PAYLOAD_TOO_LARGE('文件超过 1 MiB 文本上限');
    const after = fs.fstatSync(fd);
    if (!sameFile(stat, after) || after.size !== count || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) {
      throw ERRORS.PRECONDITION_FAILED('配置文件在读取期间变化');
    }
    const bytes = buffer.subarray(0, count);
    return { bytes, stat, etag: etagFor(bytes) };
  } finally {
    fs.closeSync(fd);
  }
}

function configText(bytes) {
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw ERRORS.BAD_REQUEST('配置必须是 UTF-8 文本', { errors: [{ code: 'CONFIG_ENCODING', line: 0, message: '配置必须是 UTF-8 文本' }] }); }
}


function maskJson(value, keys = [], prefix = '') {
  if (Array.isArray(value)) return value.map((v, i) => maskJson(v, keys, `${prefix}[${i}]`));
  if (!value || typeof value !== 'object') return value;
  const out = Object.create(null);
  for (const [key, v] of Object.entries(value)) {
    const p = prefix ? `${prefix}.${key}` : key;
    let maskedValue;
    if (SENSITIVE.test(key)) {
      keys.push(p);
      maskedValue = typeof v === 'string' ? MASK : null;
    } else maskedValue = maskJson(v, keys, p);
    Object.defineProperty(out, key, { value: maskedValue, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

function hasSensitive(value) {
  if (Array.isArray(value)) return value.some(hasSensitive);
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([k, v]) => SENSITIVE.test(k) || hasSensitive(v));
}

function assertSecretEditsSafe(original, incoming, pathPrefix = '') {
  const fail = (field, code = 'SECRET_EDIT_UNSUPPORTED') => {
    throw ERRORS.BAD_REQUEST('敏感字段只能通过显式密钥编辑机制修改；读取后请原样回写脱敏占位', { errors: [{ line: 0, code, field }] });
  };
  if (Array.isArray(incoming)) {
    if (!Array.isArray(original)) { if (hasSensitive(original) || hasSensitive(incoming)) fail(pathPrefix, 'SECRET_STRUCTURE_CHANGED'); return; }
    if (hasSensitive(original)) {
      // Reordering identical masked entries is indistinguishable from a no-op,
      // so multi-entry secret arrays are read-only via this API. Single-entry
      // arrays may only be written back in exact masked shape.
      if (original.length > 1) fail(pathPrefix, 'SECRET_ARRAY_READ_ONLY');
      const expected = JSON.stringify(maskJson(original, []));
      if (JSON.stringify(incoming) !== expected) fail(pathPrefix, 'SECRET_STRUCTURE_CHANGED');
      return;
    }
    for (let i = 0; i < incoming.length; i++) assertSecretEditsSafe(original[i], incoming[i], `${pathPrefix}[${i}]`);
    return;
  }
  if (!incoming || typeof incoming !== 'object') {
    if (hasSensitive(original)) fail(pathPrefix, 'SECRET_STRUCTURE_CHANGED');
    return;
  }
  if (Array.isArray(original) && hasSensitive(original)) fail(pathPrefix, 'SECRET_STRUCTURE_CHANGED');
  const origObj = original && typeof original === 'object' && !Array.isArray(original) ? original : Object.create(null);
  for (const key of Object.keys(incoming)) {
    const field = pathPrefix ? `${pathPrefix}.${key}` : key;
    if (SENSITIVE.test(key)) {
      if (!Object.prototype.hasOwnProperty.call(origObj, key)) fail(field, 'SECRET_FIELD_ADDED');
      const orig = origObj[key];
      const next = incoming[key];
      const allowed = typeof orig === 'string' ? next === MASK : (next === MASK || next === null);
      if (!allowed) fail(field);
    } else assertSecretEditsSafe(origObj[key], incoming[key], field);
  }
  for (const key of Object.keys(origObj)) {
    if (!Object.hasOwn(incoming, key) && (SENSITIVE.test(key) || hasSensitive(origObj[key]))) {
      fail(pathPrefix ? `${pathPrefix}.${key}` : key, 'SECRET_FIELD_REMOVED');
    }
  }
}

function restoreJson(original, incoming, pathPrefix = '') {
  if (Array.isArray(incoming)) {
    return incoming.map((v, i) => restoreJson(Array.isArray(original) ? original[i] : undefined, v, `${pathPrefix}[${i}]`));
  }
  if (!incoming || typeof incoming !== 'object') return incoming;
  const out = Object.create(null);
  for (const [key, v] of Object.entries(incoming)) {
    const p = pathPrefix ? `${pathPrefix}.${key}` : key;
    let restored;
    if (SENSITIVE.test(key)) {
      const orig = original && typeof original === 'object' ? original[key] : undefined;
      if (v === MASK && orig !== undefined) restored = orig;
      else if (v === null && orig !== undefined && typeof orig !== 'string') restored = orig;
      else restored = v;
    } else restored = restoreJson(original && typeof original === 'object' ? original[key] : undefined, v, p);
    Object.defineProperty(out, key, { value: restored, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

function mergeSensitiveBlocks(currentText, incomingText) {
  const current = parsePropertiesBlocks(currentText);
  const incoming = parsePropertiesBlocks(incomingText);
  const byKey = new Map();
  for (const b of current.blocks) {
    if (b.kind === 'prop' && b.sensitive) {
      if (!byKey.has(b.keyCanon)) byKey.set(b.keyCanon, []);
      byKey.get(b.keyCanon).push(b);
    }
  }
  const offsets = new Map();
  for (const block of incoming.blocks) {
    if (block.kind !== 'prop' || !block.sensitive) continue;
    const prior = byKey.get(block.keyCanon);
    const index = offsets.get(block.keyCanon) ?? 0;
    if (block.value !== MASK || !prior || index >= prior.length) {
      throw ERRORS.BAD_REQUEST('请原样保留敏感字段的脱敏占位', { errors: [{ line: 0, code: 'SECRET_EDIT_UNSUPPORTED' }] });
    }
    offsets.set(block.keyCanon, index + 1);
    block.rawLines = prior[index].rawLines;
  }
  if ([...byKey.entries()].some(([key, blocks]) => offsets.get(key) !== blocks.length)) {
    throw ERRORS.BAD_REQUEST('敏感字段不能删除或移动', { errors: [{ line: 0, code: 'SECRET_FIELD_REMOVED' }] });
  }
  return serializeBlocks(incoming);
}

export class ConfigService {
  constructor({ instances, audit, bus, locks = null }) {
    this.instances = instances;
    this.ports = instances.db ? new InstancePortRepository(instances.db) : null;
    this.locks = locks;
    this.audit = audit;
    this.bus = bus;
  }

  rawInstance(instanceId) {
    const instance = this.instances.get(instanceId);
    if (!instance || instance.deletedAtMs) throw ERRORS.INSTANCE_NOT_FOUND();
    return instance;
  }

  relativePath(relPath) {
    if (typeof relPath !== 'string' || !relPath) throw ERRORS.BAD_REQUEST('path 必填');
    if (path.isAbsolute(relPath) || relPath.includes('\0') || relPath.includes('\\') || relPath.split('/').includes('..')) {
      throw ERRORS.PATH_ESCAPE({ path: relPath });
    }
    const relative = path.posix.normalize(relPath).replace(/\/$/, '');
    if (relative === '.') throw ERRORS.BAD_REQUEST('path 必须指向文件或子目录');
    return relative;
  }

  assertSafePath(instance, relative) {
    const target = resolveInside(instance.rootDir, relative);
    let cursor = instance.rootDir;
    if (fs.lstatSync(cursor).isSymbolicLink()) throw ERRORS.FORBIDDEN('实例根目录不允许符号链接');
    for (const segment of relative.split('/')) {
      cursor = path.join(cursor, segment);
      let stat;
      try { stat = fs.lstatSync(cursor); } catch { throw ERRORS.NOT_FOUND('路径不存在'); }
      if (stat.isSymbolicLink()) throw ERRORS.FORBIDDEN('配置路径不允许符号链接');
    }
    return target;
  }

  assertSafeFile(instance, relative) {
    if (relative === 'eula.txt') throw ERRORS.FORBIDDEN('eula.txt 只能由用户本人确认，工具不代签');
    if (!allowedConfigPath(relative)) throw ERRORS.FORBIDDEN('该路径不在可编辑白名单内（server.properties、config/、plugins/、mods/）');
    const file = this.assertSafePath(instance, relative);
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) throw ERRORS.NOT_FOUND('文件不存在');
    if (stat.nlink > 1) throw ERRORS.FORBIDDEN('配置文件不允许硬链接别名');
    const eula = path.join(instance.rootDir, 'eula.txt');
    if (fs.existsSync(eula)) {
      const eulaStat = fs.statSync(eula);
      if (eulaStat.dev === stat.dev && eulaStat.ino === stat.ino) throw ERRORS.FORBIDDEN('配置文件不能别名到 eula.txt');
    }
    return file;
  }

  list(instanceId, relPath = '') {
    const instance = this.rawInstance(instanceId);
    const relative = relPath ? this.relativePath(relPath) : '';
    const dir = relative ? this.assertSafePath(instance, relative) : instance.rootDir;
    if (!fs.lstatSync(dir).isDirectory()) throw ERRORS.NOT_FOUND('目录不存在');
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .filter((entry) => !entry.name.startsWith('.') && !entry.isSymbolicLink())
      .map((entry) => {
        const child = relative ? `${relative}/${entry.name}` : entry.name;
        const stat = fs.lstatSync(path.join(dir, entry.name));
        const editable = allowedConfigPath(child) && stat.isFile() && stat.nlink === 1 &&
          EDITABLE_EXT.has(path.extname(entry.name).toLowerCase()) && stat.size <= MAX_WRITE;
        return {
          name: entry.name,
          type: entry.isDirectory() ? 'dir' : 'file',
          sizeBytes: entry.isDirectory() ? null : stat.size,
          mtimeMs: stat.mtimeMs,
          editable,
        };
      })
      .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
    const parent = relative ? path.posix.dirname(relative) : null;
    return { path: relative, parent: parent === '.' ? '' : parent, entries, nextCursor: null };
  }

  read(instanceId, relPath) {
    const instance = this.rawInstance(instanceId);
    const relative = this.relativePath(relPath);
    const file = this.assertSafeFile(instance, relative);
    const ext = path.extname(file).toLowerCase();
    if (!EDITABLE_EXT.has(ext)) throw ERRORS.BAD_REQUEST('该文件类型不支持文本编辑');
    const { bytes, stat, etag } = readConfigBytes(file);
    let masked = null;
    let parsed = null;
    let errors = [];
    let redactedKeys = [];
    try {
      const raw = configText(bytes);
      if (ext === '.json') {
        try { parsed = maskJson(JSON.parse(raw), redactedKeys); }
        catch { throw ERRORS.BAD_REQUEST('JSON 解析失败', { errors: [{ line: 0, code: 'JSON_PARSE_FAILED', message: 'JSON 解析失败（内容不回显）' }] }); }
        masked = formatJson(parsed, raw);
      } else if (ext === '.properties') {
        const blocks = parsePropertiesBlocks(raw);
        for (const block of blocks.blocks) {
          if (block.kind !== 'prop' || !block.sensitive) continue;
          redactedKeys.push(block.keyCanon);
          block.rawLines = [`${block.rawKey}=${MASK}`];
        }
        masked = serializeBlocks(blocks);
        errors = this.validate(raw, ext);
        if (errors.length) masked = null;
      } else {
        ({ raw: masked, redactedKeys } = maskStructuredConfig(raw, ext));
      }
    } catch (error) {
      if (error.code !== 'BAD_REQUEST') throw error;
      errors = error.details.errors;
    }
    return {
      path: relative,
      format: ext.slice(1),
      sizeBytes: stat.size,
      etag,
      raw: masked,
      redactedKeys,
      parsed,
      errors,
    };
  }

  // Internal structured editors own their narrower authorization and hold the
  // instance lock before committing this snapshot through commitConfigFile.
  readEditableSnapshot(instanceId, relPath) {
    const instance = this.rawInstance(instanceId);
    const relative = this.relativePath(relPath);
    const file = this.assertSafeFile(instance, relative);
    const original = readConfigBytes(file);
    return { instance, relative, file, original, source: configText(original.bytes) };
  }

  serverPropertiesFile(instance) {
    const file = resolveInside(instance.rootDir, SERVER_PROPERTIES);
    const stat = fs.lstatSync(instance.rootDir, { throwIfNoEntry: false });
    if (!stat?.isDirectory() || stat.isSymbolicLink()) throw ERRORS.NOT_FOUND('实例配置目录尚未就绪');
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) return { file, original: null };
    return { file, original: readConfigBytes(this.assertSafeFile(instance, SERVER_PROPERTIES)) };
  }

  readServerProperties(instanceId, canEdit) {
    const instance = this.rawInstance(instanceId);
    const { original } = this.serverPropertiesFile(instance);
    const raw = original ? configText(original.bytes) : '';
    const errors = this.validate(raw, '.properties');
    if (errors.length) throw ERRORS.BAD_REQUEST('当前服务器属性无法安全编辑', { errors });
    return {
      path: SERVER_PROPERTIES, exists: Boolean(original), etag: original?.etag ?? MISSING_PROPERTIES_ETAG,
      canEdit, port: instance.port,
      ...(this.ports ? { portEdit: { etag: portEditEtag(instance, original?.etag ?? null),
        stopped: instance.state === 'stopped' && !this.ports.hasProcess(instance.id) } } : {}),
      ...describeServerProperties(raw, instance.port, instance.mcVersion),
    };
  }

  recoverPortSnapshot(instance) {
    if (!this.ports) return;
    return recoverPortChange({ instance, ports: this.ports,
      readSnapshot: current => this.serverPropertiesFile(current), readBytes: readConfigBytes });
  }

  async recoverPendingPortChanges(locks, logger = console) {
    for (const instanceId of this.ports?.pendingIds() ?? []) {
      try {
        await locks.withLock(instanceId, { purpose: 'config-write', waitMs: 0, operationId: 'config:recover-port' }, () => {
          this.recoverPortSnapshot(this.rawInstance(instanceId));
        });
      } catch {
        logger.warn('端口事务需要恢复', { instanceId });
      }
    }
  }

  async writeServerPort(instanceId, body, ifMatch, { actor = 'local-shell', requestId = null } = {}) {
    const targetPort = body.port;
    if (Object.keys(body).length !== 1 || !Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
      throw ERRORS.BAD_REQUEST('端口必须是 1–65535 的整数，且需单独保存');
    }
    if (!this.ports) throw ERRORS.LOCK_UNAVAILABLE();
    return this.locks.withLock(instanceId, { purpose: 'config-write', waitMs: 0, operationId: 'config:instance-port' }, async () => {
      const instance = this.rawInstance(instanceId);
      assertPortStopped(instance, this.ports);
      this.recoverPortSnapshot(instance);
      const { original } = this.serverPropertiesFile(instance);
      if (ifMatch !== portEditEtag(instance, original?.etag ?? null)) {
        throw ERRORS.PRECONDITION_FAILED('实例端口或服务器属性已变化，请重新读取');
      }
      if (targetPort === instance.port) return { port: instance.port, restartRequired: false };
      const raw = original ? configText(original.bytes) : managedServerProperties(targetPort);
      const priorErrors = this.validate(raw, '.properties');
      if (priorErrors.length) throw ERRORS.BAD_REQUEST('当前服务器属性无法安全编辑', { errors: priorErrors });
      const modified = applyServerPort(raw, targetPort, instance.mcVersion);
      this.validateWorldPaths(instance, modified);
      const bytes = Buffer.from(modified);
      if (bytes.length > MAX_WRITE) throw ERRORS.PAYLOAD_TOO_LARGE('配置文件超过 1 MiB 写入上限');
      const reservation = await holdTargetPort(this.instances, instance, targetPort);
      try {
        commitPortChange({ instance, targetPort, original, bytes, targetEtag: etagFor(bytes), instances: this.instances, ports: this.ports,
          audit: this.audit, actor, requestId, readSnapshot: current => this.serverPropertiesFile(current), readBytes: readConfigBytes });
      } finally {
        await reservation.release();
      }
      this.bus.publish('config.changed', { instanceId, path: SERVER_PROPERTIES }, { instanceId });
      this.bus.publish('instance.port.changed', { instanceId, port: targetPort }, { instanceId });
      return { port: targetPort, restartRequired: true };
    });
  }

  async writeServerProperties(instanceId, body, ifMatch, options) {
    if (!this.locks) throw ERRORS.LOCK_UNAVAILABLE();
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
      (body.initialize !== undefined && typeof body.initialize !== 'boolean')) {
      throw ERRORS.BAD_REQUEST('属性变更格式无效');
    }
    if (Object.hasOwn(body, 'port')) return this.writeServerPort(instanceId, body, ifMatch, options);
    return this.locks.withLock(instanceId, {
      purpose: 'config-write', waitMs: 0, operationId: `config:${SERVER_PROPERTIES}`,
    }, () => {
      const instance = this.rawInstance(instanceId);
      this.recoverPortSnapshot(instance);
      const { file, original } = this.serverPropertiesFile(instance);
      if (ifMatch !== (original?.etag ?? MISSING_PROPERTIES_ETAG)) {
        throw ERRORS.PRECONDITION_FAILED('服务器属性已变化，请重新读取');
      }
      if (!original && !body.initialize) throw ERRORS.NOT_FOUND('请先创建服务器属性文件');
      if (original && body.initialize) throw ERRORS.PRECONDITION_FAILED('服务器属性文件已存在，请重新读取');
      const raw = original ? configText(original.bytes) : managedServerProperties(instance.port);
      const priorErrors = this.validate(raw, '.properties');
      if (priorErrors.length) throw ERRORS.BAD_REQUEST('当前服务器属性无法安全编辑', { errors: priorErrors });
      const restored = applyServerProperties(raw, instance.port, instance.mcVersion, body);
      this.validateWorldPaths(instance, restored);
      const errors = this.validate(restored, '.properties');
      if (errors.length) throw ERRORS.BAD_REQUEST('服务器属性校验失败', { errors });
      const bytes = Buffer.from(restored);
      if (bytes.length > MAX_WRITE) throw ERRORS.PAYLOAD_TOO_LARGE('还原后的文件超过 1 MiB 写入上限');
      if (original && restored === raw) return { path: SERVER_PROPERTIES, etag: original.etag, bytes: bytes.length, restartRequired: false };
      return this.commitConfigFile(instance, SERVER_PROPERTIES, file, bytes, original, options);
    });
  }

  async write(instanceId, relPath, { content, ifMatch }, options = {}) {
    if (!this.locks) throw ERRORS.LOCK_UNAVAILABLE();
    return this.locks.withLock(instanceId, {
      purpose: 'config-write', waitMs: 0, operationId: `config:${relPath}`,
    }, () => this._writeLocked(instanceId, relPath, { content, ifMatch }, options));
  }

  _writeLocked(instanceId, relPath, { content, ifMatch }, { actor = 'local-shell', requestId = null } = {}) {
    const instance = this.rawInstance(instanceId);
    const relative = this.relativePath(relPath);
    const file = this.assertSafeFile(instance, relative);
    const ext = path.extname(file).toLowerCase();
    if (relative === SERVER_PROPERTIES) this.recoverPortSnapshot(instance);
    if (!EDITABLE_EXT.has(ext)) throw ERRORS.BAD_REQUEST('该文件类型不支持文本编辑');
    if (typeof content !== 'string') throw ERRORS.BAD_REQUEST('content 必须是字符串');
    if (Buffer.byteLength(content) > MAX_WRITE) throw ERRORS.PAYLOAD_TOO_LARGE('文件超过 1 MiB 写入上限');
    if (!ifMatch) throw ERRORS.PRECONDITION_FAILED('写配置需要 If-Match（ETag）');
    const originalFile = readConfigBytes(file);
    if (ifMatch !== originalFile.etag) throw ERRORS.PRECONDITION_FAILED('配置已被其他修改，请重新读取', { currentEtag: originalFile.etag });
    const current = configText(originalFile.bytes);
    if (ext === '.properties') {
      const errors = this.validate(current, ext);
      if (errors.length) throw ERRORS.BAD_REQUEST('当前配置无法安全编辑', { errors });
    }

    let restored = content;
    if (ext === '.json') {
      let parsed;
      try { parsed = JSON.parse(content); } catch {
        throw ERRORS.BAD_REQUEST('配置语法校验失败', { errors: [{ line: 0, code: 'JSON_PARSE_FAILED', message: 'JSON 解析失败（内容不回显）' }] });
      }
      let original;
      try { original = JSON.parse(current); } catch {
        throw ERRORS.BAD_REQUEST('当前 JSON 无法安全编辑', { errors: [{ line: 0, code: 'JSON_PARSE_FAILED', message: 'JSON 解析失败（内容不回显）' }] });
      }
      assertSecretEditsSafe(original, parsed);
      restored = formatJson(restoreJson(original, parsed), current);
    } else if (ext === '.properties') {
      restored = mergeSensitiveBlocks(current, content);
    } else {
      restored = restoreStructuredConfig(current, content, ext);
    }
    const errors = this.validate(restored, ext);
    const blocking = errors.filter((e) => e.severity !== 'warning');
    if (blocking.length > 0) throw ERRORS.BAD_REQUEST('配置语法校验失败', { errors: blocking });
    if (relative === SERVER_PROPERTIES) {
      const portRows = source => parsePropertiesBlocks(source).blocks.filter(row => row.keyCanon === 'server-port').map(row => row.rawLines);
      if (JSON.stringify(portRows(current)) !== JSON.stringify(portRows(restored))) {
        throw ERRORS.BAD_REQUEST('请在服务器属性的端口入口修改实例端口');
      }
      this.validateWorldPaths(instance, restored);
    }
    const bytes = Buffer.from(restored);
    if (bytes.length > MAX_WRITE) throw ERRORS.PAYLOAD_TOO_LARGE('还原后的文件超过 1 MiB 写入上限');

    return this.commitConfigFile(instance, relative, file, bytes, originalFile, { actor, requestId });
  }

  commitConfigFile(instance, relative, file, bytes, originalFile, { actor = 'local-shell', requestId = null } = {}) {
    const tmp = path.join(path.dirname(file), `.mc-config-${crypto.randomUUID()}.tmp`);
    const fd = fs.openSync(tmp, 'wx', 0o600);
    let replaced = false;
    try {
      try {
        fs.writeFileSync(fd, bytes);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      if (originalFile) {
        this.assertSafeFile(instance, relative);
        const latest = readConfigBytes(file);
        if (!sameFile(originalFile.stat, latest.stat) || latest.etag !== originalFile.etag) {
          throw ERRORS.PRECONDITION_FAILED('配置已被其他修改，请重新读取', { currentEtag: latest.etag });
        }
        fs.renameSync(tmp, file);
        replaced = true;
      } else {
        // link is an atomic no-clobber publish for the missing-file view.
        try { fs.linkSync(tmp, file); }
        catch (error) {
          if (error.code === 'EEXIST') throw ERRORS.PRECONDITION_FAILED('服务器属性文件已存在，请重新读取');
          throw error;
        }
      }
    } finally {
      if (!replaced) fs.rmSync(tmp, { force: true });
    }
    const newEtag = etagFor(bytes);
    this.audit.append({ instanceId: instance.id, actor, action: 'config.write', detail: { path: relative, bytes: bytes.length }, requestId });
    this.bus.publish('config.changed', { instanceId: instance.id, path: relative }, { instanceId: instance.id });
    return { path: relative, etag: newEtag, bytes: bytes.length, restartRequired: true };
  }

  /** Robust Java-properties world path validation (escaped keys/continuations). */
  validateWorldPaths(instance, text) {
    const parsed = parsePropertiesBlocks(text);
    const props = new Map();
    for (const b of parsed.blocks) if (b.kind === 'prop') props.set(b.keyCanon, unescapeJava(b.value.trim()));
    const level = props.get('level-name') ?? 'world';
    const container = props.get('world-container') ?? '.';
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(level) || level === '.' || level === '..') {
      throw ERRORS.PATH_ESCAPE({ field: 'level-name' });
    }
    if (container !== '.' && container !== './') {
      if (path.isAbsolute(container) || container.split(/[\\/]+/).includes('..') || /^[A-Za-z0-9._/-]+$/.test(container) === false) {
        throw ERRORS.PATH_ESCAPE({ field: 'world-container' });
      }
    }
    const rel = container === '.' || container === './' ? level : path.join(container, level);
    resolveInside(instance.rootDir, rel);
  }

  validate(raw, ext) {
    const errors = [];
    if (raw.includes('\u0000')) errors.push({ line: 0, message: '包含 NUL 字符' });
    if (ext === '.json') {
      try { JSON.parse(raw); } catch { errors.push({ line: 0, code: 'JSON_PARSE_FAILED', message: 'JSON 解析失败（内容不回显）' }); }
    } else if (ext === '.properties') {
      for (const block of parsePropertiesBlocks(raw).blocks) {
        if (block.kind !== 'prop') continue;
        const malformed = [block.rawKey, block.value].some((segment) => /(?:^|[^\\])(?:\\\\)*\\u(?![a-fA-F0-9]{4})/.test(segment));
        if (malformed) errors.push({ line: 0, code: 'PROPERTIES_ESCAPE_INVALID', message: 'Java properties Unicode 转义无效' });
      }
      raw.split(/\r\n|\r|\n/).forEach((line, i) => {
        if (line.length > 8192) errors.push({ line: i + 1, message: '行超过 8192 字符' });
      });
    }
    return errors;
  }
}
