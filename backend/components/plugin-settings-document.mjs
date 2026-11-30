import { isAlias, isMap, isScalar, parseDocument, visit } from 'yaml';
import { SENSITIVE_CONFIG_KEY } from '../runtime/config-structured-text.js';
import { knownPluginSetting } from './plugin-settings-schema.mjs';

const MAX_FIELDS = 1024;
const MAX_DEPTH = 32;
const MAX_EDIT = 4096;
const DECIMAL = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const INTEGER = /^-?(?:0|[1-9]\d*)$/;
const EXTRA_SENSITIVE = /(?:username|address|connection[-_]?string|webhook|uri|url|certificate|session)/i;

export class PluginSettingsError extends Error {
  constructor(status, code, message) {
    super(message);
    Object.assign(this, { status, code });
  }
}

const unparseable = () => new PluginSettingsError(422, 'PLUGIN_SETTINGS_UNREADABLE', '配置包含无效语法、别名或不支持的结构');
const badChanges = () => new PluginSettingsError(400, 'PLUGIN_SETTINGS_CHANGE_INVALID', '配置项或值无效，当前修改未保存');

function sensitiveKey(key) {
  return SENSITIVE_CONFIG_KEY.test(key) || EXTRA_SENSITIVE.test(key);
}

function fieldType(node, token) {
  if (!isScalar(node) || /[\r\n]/.test(token)) return 'unsupported';
  if (typeof node.value === 'boolean') return 'boolean';
  if (typeof node.value === 'string' && node.value.length <= MAX_EDIT) return 'text';
  if ((typeof node.value === 'bigint' || typeof node.value === 'number') && token.length <= 64 && DECIMAL.test(token) && Number.isFinite(Number(token))) return 'number';
  return 'unsupported';
}

export function parsePluginSettings(source, file, sha256) {
  const fields = new Map();
  try {
    if (source.includes('\0')) throw unparseable();
    // JSON uses the YAML AST only for source spans. JSON.parse is authoritative
    // for grammar and YAML independently rejects duplicate keys.
    if (file.endsWith('.json')) JSON.parse(source);
    const doc = parseDocument(source, { intAsBigInt: true, prettyErrors: false, strict: true, uniqueKeys: true });
    if (doc.errors.length || doc.warnings.length || !isMap(doc.contents)) throw unparseable();
    visit(doc, (_, node) => {
      if (isAlias(node) || node.anchor || node.tag) throw unparseable();
    });
    function scan(map, parent = []) {
      if (parent.length >= MAX_DEPTH) throw unparseable();
      for (const pair of map.items) {
        const key = pair.key?.value;
        if (!isScalar(pair.key) || typeof key !== 'string' || !key || key.length > 200 || /[\x00-\x1f\x7f]/.test(key)) throw unparseable();
        const path = [...parent, key];
        const id = JSON.stringify(path);
        const sensitive = sensitiveKey(key);
        if (!sensitive && isMap(pair.value) && pair.value.items.length) {
          scan(pair.value, path);
          continue;
        }
        if (fields.size >= MAX_FIELDS) throw unparseable();
        const [start, end] = pair.value?.range ?? [];
        const token = start === undefined ? '' : source.slice(start, end);
        const known = knownPluginSetting(sha256, file, path);
        const detected = sensitive ? 'unsupported' : fieldType(pair.value, token);
        const kind = known?.kind === 'enum' && detected === 'text' ? 'enum' : detected;
        const consistent = !known || kind === known.kind;
        const value = detected === 'unsupported' ? null : detected === 'number' ? token : pair.value.value;
        const field = { id, path, key, kind: consistent ? kind : 'unsupported', value: consistent ? value : null, sensitive };
        if (known) {
          field.label = known.label;
          field.description = known.description;
          if (consistent && known.options) field.options = known.options;
        }
        fields.set(id, { field, known, start, end, integer: INTEGER.test(token) });
      }
    }
    scan(doc.contents);
  } catch (error) {
    if (error instanceof PluginSettingsError) throw error;
    throw unparseable();
  }
  return fields;
}

function encode(entry, value) {
  const { field, known, integer } = entry;
  if (field.kind === 'boolean' && typeof value === 'boolean') return String(value);
  if (typeof value !== 'string' || value.length > MAX_EDIT || /[\0\r\n]/.test(value)) throw badChanges();
  if (field.kind === 'text' || (field.kind === 'enum' && field.options.includes(value))) return JSON.stringify(value);
  if (field.kind === 'number' && value.length <= 64 && DECIMAL.test(value) && Number.isFinite(Number(value))) {
    if ((integer || known?.min !== undefined) && !INTEGER.test(value)) throw badChanges();
    if (known?.min !== undefined && (Number(value) < known.min || Number(value) > known.max)) throw badChanges();
    return !integer && INTEGER.test(value) ? `${value}.0` : value;
  }
  throw badChanges();
}

export function patchPluginSettings(source, file, sha256, fields, changes) {
  if (!Array.isArray(changes) || changes.length > MAX_FIELDS) throw badChanges();
  const seen = new Set();
  const edits = [];
  for (const change of changes) {
    const id = change?.id;
    const entry = fields.get(id);
    if (!entry || seen.has(id) || entry.field.sensitive || entry.field.kind === 'unsupported') throw badChanges();
    seen.add(id);
    if (entry.field.value === change.value) continue;
    edits.push({ start: entry.start, end: entry.end, text: encode(entry, change.value) });
  }
  let result = source;
  for (const { start, end, text } of edits.sort((a, b) => b.start - a.start)) {
    result = `${result.slice(0, start)}${text}${result.slice(end)}`;
  }
  if (edits.length) parsePluginSettings(result, file, sha256);
  return result;
}
