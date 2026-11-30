import { ERRORS } from '../core/errors.js';
import { SENSITIVE_CONFIG_KEY } from './config-structured-text.js';
import { parsePropertiesBlocks, unescapeJava } from './java-properties.js';
import { managedServerPropertyValues } from './managed-server-properties.js';
import { serverPropertiesCatalog } from './server-properties-catalog.js';

const MANAGED = new Set(Object.keys(managedServerPropertyValues(25565)));
const ONLINE_MODE = 'online-mode';

function schema(catalog, key) {
  return Object.hasOwn(catalog, key) ? catalog[key] : null;
}

export function describeServerProperties(raw, port, mcVersion) {
  const definitions = serverPropertiesCatalog(mcVersion);
  const rows = parsePropertiesBlocks(raw).blocks.filter(block => block.kind === 'prop');
  const effectiveOnlineMode = rows.findLast(block => block.keyCanon === ONLINE_MODE);
  const properties = rows.filter(block => block.keyCanon !== ONLINE_MODE || block === effectiveOnlineMode).map(block => ({
    line: block.line,
    key: block.keyCanon,
    value: block.sensitive ? null : unescapeJava(block.value),
    sensitive: block.sensitive,
    managed: MANAGED.has(block.keyCanon),
  }));
  const managedValues = managedServerPropertyValues(port);
  const managedNeedsSync = Object.entries(managedValues).some(([key, value]) => {
    const matching = properties.filter(row => row.key === key);
    return matching.length !== 1 || matching[0].value !== value;
  });
  const catalog = Object.entries(definitions)
    .filter(([key]) => !SENSITIVE_CONFIG_KEY.test(key))
    .map(([key, field]) => ({ key, ...field, managed: MANAGED.has(key) }));
  // Masked rows still use the catalog's human-readable name.
  return {
    properties: properties.map(row => row.sensitive ? { ...row, label: schema(definitions, row.key)?.label ?? '敏感扩展属性' } : row),
    catalog, managedValues, managedNeedsSync,
  };
}

function escapeProperty(text, key = false) {
  return text.replace(/[\u0000-\u001f\u007f-\uffff\\:=#! ]/g, (ch, offset) => {
    switch (ch) {
      case '\\': return '\\\\';
      case '\t': return '\\t';
      case '\n': return '\\n';
      case '\r': return '\\r';
      case '\f': return '\\f';
      case ' ': return key || offset === 0 ? '\\ ' : ' ';
      case ':':
      case '=':
      case '#':
      case '!': return key ? '\\' + ch : ch;
      default: return '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0');
    }
  });
}

function checkValue(definitions, key, value) {
  if (typeof value !== 'string' || value.length > 8192 || value.includes('\0')) {
    throw ERRORS.BAD_REQUEST('属性值必须为长度有效的文本', { key });
  }
  const field = schema(definitions, key);
  if (field?.type === 'boolean' && value !== 'true' && value !== 'false') {
    throw ERRORS.BAD_REQUEST('请选择 true 或 false', { key });
  }
  if (field?.type === 'integer' && (!/^[+-]?\d+$/.test(value) ||
    !Number.isSafeInteger(Number(value)) || Number(value) < field.min || Number(value) > field.max)) {
    throw ERRORS.BAD_REQUEST(`数值须为 ${field.min} 到 ${field.max} 的整数`, { key });
  }
  if (field?.type === 'enum' && !field.custom && !field.options.some(option => option.value === value)) {
    throw ERRORS.BAD_REQUEST('请选择该属性支持的值', { key });
  }
}

export function applyServerProperties(raw, port, mcVersion, { changes = [], additions = [], syncManaged = false } = {}, managedOverride = null) {
  const definitions = serverPropertiesCatalog(mcVersion);
  if (!Array.isArray(changes) || !Array.isArray(additions) || typeof syncManaged !== 'boolean') {
    throw ERRORS.BAD_REQUEST('属性变更格式无效');
  }
  const { blocks, newline } = parsePropertiesBlocks(raw);
  const rows = blocks.filter(block => block.kind === 'prop');
  const byLine = new Map(rows.map(block => [block.line, block]));
  const usedKeys = new Set(rows.map(block => block.keyCanon));
  const updated = new Map();
  const appended = new Map();
  for (const change of changes) {
    const block = byLine.get(change?.line);
    if (!block || block.keyCanon !== change.key || updated.has(block.line)) {
      throw ERRORS.BAD_REQUEST('属性行与原配置不符或重复，请重新加载');
    }
    if (block.sensitive || MANAGED.has(block.keyCanon)) {
      throw ERRORS.BAD_REQUEST('敏感和托管属性通过各自入口处理', { key: block.keyCanon });
    }
    if (change.value !== null) checkValue(definitions, block.keyCanon, change.value);
    updated.set(block.line, change.value);
  }
  const onlineModeRows = rows.filter(block => block.keyCanon === ONLINE_MODE);
  const onlineModeChanges = onlineModeRows.filter(block => updated.has(block.line));
  if (onlineModeChanges.length > 1) throw ERRORS.BAD_REQUEST('玩家账号验证只能保存一个值', { key: ONLINE_MODE });
  if (onlineModeChanges.length === 1) {
    // Java reads the last definition. A deliberate selector change (or removal)
    // resolves earlier duplicates of this key without rewriting other rows.
    for (const block of onlineModeRows) {
      if (block !== onlineModeChanges[0]) updated.set(block.line, null);
    }
  }
  for (const addition of additions) {
    const { key, value } = addition ?? {};
    if (typeof key !== 'string' || !key || key.length > 120 || key.trim() !== key || /[\u0000-\u001f]/.test(key) ||
      usedKeys.has(key) || SENSITIVE_CONFIG_KEY.test(key) || MANAGED.has(key)) {
      throw ERRORS.BAD_REQUEST('新增属性键为空、重复、敏感或受托管', { key });
    }
    checkValue(definitions, key, value);
    usedKeys.add(key);
    appended.set(key, value);
  }
  const managed = managedOverride ?? (syncManaged ? managedServerPropertyValues(port) : {});
  for (const [key, value] of Object.entries(managed)) {
    const matches = rows.filter(block => block.keyCanon === key);
    const first = matches[0];
    if (!first) appended.set(key, value);
    else if (unescapeJava(first.value) !== value || matches.length > 1 || (managedOverride &&
      (first.rawKey !== key || first.rawValue !== `=${value}` || first.rawLines.length !== 1))) updated.set(first.line, value);
    for (const duplicate of matches.slice(1)) updated.set(duplicate.line, null);
  }
  // Use physical lines with their original endings. Unchanged comments, keys,
  // continued values, and mixed line endings never pass through a serializer.
  const physical = raw.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [];
  for (const [line, value] of updated) {
    const block = byLine.get(line);
    const index = line - 1;
    const last = index + block.rawLines.length - 1;
    const ending = physical[last]?.match(/(?:\r\n|\r|\n)$/)?.[0] ?? '';
    const key = Object.hasOwn(managedOverride ?? {}, block.keyCanon) ? block.keyCanon : block.rawKey;
    physical[index] = value === null ? '' : `${key}=${escapeProperty(value)}${ending}`;
    for (let i = index + 1; i <= last; i++) physical[i] = '';
  }
  let result = physical.join('');
  if (appended.size) {
    if (result && !/[\r\n]$/.test(result)) result += newline;
    // Preserve a continued value ending at EOF when new lines follow it.
    const last = parsePropertiesBlocks(result).blocks.at(-1);
    const slashes = last?.kind === 'prop' ? (last.rawLines.at(-1).match(/\\+$/)?.[0].length ?? 0) : 0;
    if (slashes % 2 === 1) result += newline;
    for (const [key, value] of appended) result += `${escapeProperty(key, true)}=${escapeProperty(value)}${newline}`;
  }
  return result;
}

export function applyServerPort(raw, port, mcVersion) {
  return applyServerProperties(raw, port, mcVersion, {}, { 'server-port': String(port) });
}
