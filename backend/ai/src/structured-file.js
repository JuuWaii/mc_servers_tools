import { extname } from 'node:path';
import { parseTOML } from 'toml-eslint-parser';
import { isAlias, isMap, isScalar, parseDocument, visit } from 'yaml';
import { parseJavaPropertiesDetailed, unescapeJava } from '../../runtime/config-service.js';
import { CONFIG_MASK, SENSITIVE_CONFIG_KEY } from '../../runtime/config-structured-text.js';
import { AiError } from './budget.js';
import { redactString } from './redact.js';
import { findProtectedSpans, maskText, SENTINEL_RE, unmaskText } from './tokens.js';

const EXTENSIONS = Object.freeze({ json: ['.json'], text: ['.txt'], properties: ['.properties'], yaml: ['.yaml', '.yml'], toml: ['.toml'] });
const POLICY_FILES = /^(?:eula|ops|(?:white|allow)list|banned-(?:ips|players)|permissions|usercache)(?:\.|$)/i;
const POLICY_KEY = /(?:\b|_)(?:permissions?|operators?|whitelist|allowlist|blacklist|banned|commands?|roles?|auth|security|console|rcon|eula)(?:\b|_)/i;
const SENSITIVE_KEY = /(?:authorization|bearer|cookie|session[-_]?key)/i;
const PRESENTATION_KEYS = new Set(['motd', 'message', 'title', 'subtitle', 'description', 'display-name', 'displayname', 'welcome', 'welcome-message', 'greeting']);
const NON_PROSE = /^(?:true|false|yes|no|on|off|null|none|nan|[+-]?(?:infinity|0x[\da-f]+|0b[01]+|0o[0-7]+|\d+(?:\.\d*)?(?:e[+-]?\d+)?|\.\d+)(?:[fdl])?)$/i;
const PROPERTY_ESCAPE = /\\(?:u[\da-fA-F]{4}|[^u\r\n])/y;
const BAD_PROPERTY_ESCAPE = /(?:^|[^\\])(?:\\\\)*\\u(?![\da-fA-F]{4})/;
const TRAILING_PROPERTY_ESCAPE = /(?:^|[^\\])(?:\\\\)*\\$/;

export function assertTranslationFileType(type) {
  if (typeof type !== 'string' || !Object.hasOwn(EXTENSIONS, type)) {
    throw new AiError('UNSUPPORTED_FILE_TYPE', '文件汉化支持 JSON、纯文本、Java properties、YAML 和 TOML');
  }
}

export function assertTranslationFilePath(type, relPath) {
  assertTranslationFileType(type);
  const parts = typeof relPath === 'string' ? relPath.split('/') : [];
  if (!parts.length || !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(relPath) || parts.includes('..')
    || !EXTENSIONS[type].includes(extname(relPath)) || parts.some((part) => POLICY_FILES.test(part))) {
    throw new AiError('UNSUPPORTED_PATH', '请选择与所选格式匹配的实例内配置文件；权限及协议文件受保护');
  }
  if (type === 'json' || type === 'text' || type === 'properties' && relPath === 'server.properties') return;
  if (!/^(?:config|plugins|mods)\//.test(relPath) || !parts.every((part) => /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(part))) {
    throw new AiError('UNSUPPORTED_PATH', '结构化配置仅支持 server.properties 和 config/、plugins/、mods/ 下与格式匹配的文件');
  }
}

function presentationPath(path) {
  const names = path.flatMap((part) => part.split('.'));
  return PRESENTATION_KEYS.has(names.at(-1)?.toLowerCase()) && path.every((part) =>
    !SENSITIVE_CONFIG_KEY.test(part) && !SENSITIVE_KEY.test(part) && !POLICY_KEY.test(part)
    && Object.keys(redactString(part).counts).length === 0);
}

function prose(value) {
  const trimmed = value.trim();
  return trimmed && /\p{L}/u.test(trimmed) && !NON_PROSE.test(trimmed);
}

function matchingTokens(before, after) {
  const desired = findProtectedSpans(before).spans;
  const actual = findProtectedSpans(after).spans;
  return desired.length === actual.length && desired.every((token, i) => token.text === actual[i].text);
}

function validateProse(before, after) {
  if (!prose(after)) throw new AiError('SCHEMA_VIOLATION', '译文必须保留可显示的字符串值');
  if (Object.keys(redactString(after).counts).length > 0) throw new AiError('SENSITIVE_RESULT', '译文包含敏感内容');
  return matchingTokens(before, after);
}

function propertiesLayout(source, relPath) {
  const { blocks } = parseJavaPropertiesDetailed(source);
  const endings = source.matchAll(/\r\n|\r|\n/g);
  const seen = new Set();
  const duplicates = new Set();
  const fields = [];
  let offset = 0;
  for (const block of blocks) {
    const lines = block.kind === 'raw' ? block.lines : block.rawLines;
    const start = offset;
    const firstEnding = endings.next().value;
    const end = firstEnding?.index ?? source.length;
    let lastEnding = firstEnding;
    for (let i = 1; i < lines.length; i++) lastEnding = endings.next().value;
    offset = lastEnding ? lastEnding.index + lastEnding[0].length : source.length;
    // The shared config parser is deliberately permissive about leading whitespace.
    // Reject the case where Java's narrower indentation grammar might split blocks differently.
    if (lines.some((line) => /[^ \t\f]/.test(line.match(/^\s*/)[0]))) {
      throw new AiError('INVALID_STRUCTURE', 'properties 包含 Java 无法识别的缩进');
    }
    if (block.kind !== 'prop') continue;
    if ([block.rawKey, block.value].some((part) => BAD_PROPERTY_ESCAPE.test(part))) {
      throw new AiError('INVALID_STRUCTURE', 'properties 包含无效的 Unicode 转义');
    }
    if (seen.has(block.keyCanon)) duplicates.add(block.keyCanon);
    seen.add(block.keyCanon);
    if (lines.length !== 1 || TRAILING_PROPERTY_ESCAPE.test(block.value)) continue;
    if (relPath === 'server.properties' ? block.keyCanon !== 'motd' : !presentationPath([block.keyCanon])) continue;
    const decoded = unescapeJava(block.value);
    if (prose(decoded)) fields.push({ keyPath: block.keyCanon, start: Math.max(start, end - block.value.length), end, value: decoded });
  }
  return fields.filter((field) => !duplicates.has(field.keyPath));
}

function escapePropertyLiteral(text, atStart) {
  return text.replace(/[ =:\\\u0000-\u001f\u007f-\uffff]/g, (char, offset) => {
    if (char === ' ' || char === '=' || char === ':') return atStart && offset === 0 ? `\\${char}` : char;
    if (char === '\\') return '\\\\';
    return `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`;
  });
}

async function translateProperty(raw, value, translator) {
  const units = [];
  const spans = [];
  for (let offset = 0; offset < raw.length;) {
    const start = offset;
    PROPERTY_ESCAPE.lastIndex = offset;
    const escape = PROPERTY_ESCAPE.exec(raw);
    offset = escape ? PROPERTY_ESCAPE.lastIndex : offset + 1;
    if (escape) spans.push({ start: units.length, end: units.length + 1 });
    units.push({ start, end: offset });
  }
  if (units.length !== value.length) throw new AiError('INVALID_STRUCTURE', 'properties 值的转义边界不一致');
  spans.push(...findProtectedSpans(value).spans);
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged = [];
  for (const { start, end } of spans) {
    const previous = merged.at(-1);
    if (previous && previous.end > start) previous.end = Math.max(previous.end, end);
    else merged.push({ start, end });
  }
  const { masked, tokens } = maskText(value, merged.map(({ start, end }) => ({
    start, end, text: raw.slice(units[start].start, units[end - 1].end),
  })));
  if (!prose(masked.replace(SENTINEL_RE, ''))) return { ok: true, text: raw };
  const translated = await translator(masked);
  if (typeof translated !== 'string') return { ok: false, reason: 'translator-non-string' };
  if (translated === masked) return { ok: true, text: raw };
  const restored = unmaskText(translated, tokens, { encodeLiteral: escapePropertyLiteral, preserveOrder: true });
  if (restored.ok && !validateProse(value, unescapeJava(restored.text))) return { ok: false, reason: 'tokens-changed' };
  return restored;
}

function yamlLayout(content) {
  const doc = parseDocument(content, { strict: true, uniqueKeys: true, prettyErrors: false });
  if (doc.errors.length || doc.warnings.length) throw new AiError('INVALID_STRUCTURE', 'YAML 语法校验失败');
  visit(doc, (_, node) => {
    if (isAlias(node) || node.anchor || node.tag) throw new AiError('INVALID_STRUCTURE', 'YAML 锚点、别名和显式标签受保护');
  });
  const fields = [];
  function scan(node, path) {
    if (path.length > 64) throw new AiError('INVALID_STRUCTURE', 'YAML 配置嵌套超过上限');
    if (!isMap(node)) return;
    for (const { key, value } of node.items) {
      if (!isScalar(key) || typeof key.value !== 'string') continue;
      const next = [...path, key.value];
      if (isMap(value)) scan(value, next);
      else if (isScalar(value) && typeof value.value === 'string' && !value.type?.startsWith('BLOCK')) {
        addScalarField(content, fields, next, value);
      }
    }
  }
  scan(doc.contents, []);
  return fields;
}

function tomlLayout(content) {
  let document;
  try { document = parseTOML(content); }
  catch { throw new AiError('INVALID_STRUCTURE', 'TOML 语法校验失败'); }
  const fields = [];
  function entry(node, parent) {
    const value = node.value;
    if (value.type !== 'TOMLValue' || value.kind !== 'string' || value.multiline) return;
    const path = [...parent, ...node.key.keys.map((key) => key.name ?? key.value)];
    addScalarField(content, fields, path, value);
  }
  for (const node of document.body[0].body) {
    if (node.type !== 'TOMLTable') entry(node, []);
    else if (node.kind === 'standard' && node.resolvedKey.every((part) => typeof part === 'string')) {
      for (const child of node.body) entry(child, node.resolvedKey);
    }
  }
  return fields;
}

function addScalarField(content, fields, path, scalar) {
  const [start, end] = scalar.range;
  if (presentationPath(path) && prose(scalar.value) && !/[\r\n]/.test(content.slice(start, end))) {
    fields.push({ keyPath: path.join('.'), start, end, value: scalar.value });
  }
}

async function translateScalar(raw, value, translator) {
  const { masked, tokens } = maskText(value);
  if (!prose(masked.replace(SENTINEL_RE, ''))) return { ok: true, text: raw };
  const translated = await translator(masked);
  if (typeof translated !== 'string') return { ok: false, reason: 'translator-non-string' };
  if (translated === masked) return { ok: true, text: raw };
  const restored = unmaskText(translated, tokens, { preserveOrder: true });
  if (!restored.ok) return restored;
  if (!validateProse(value, restored.text)) return { ok: false, reason: 'tokens-changed' };
  return { ok: true, text: JSON.stringify(restored.text).replace(/\u007f/g, '\\u007f') };
}

function layout(content, type, relPath) {
  if (content.includes('\0')) throw new AiError('INVALID_STRUCTURE', '配置包含 NUL 字符');
  if (type === 'properties') return propertiesLayout(content, relPath);
  return type === 'yaml' ? yamlLayout(content) : tomlLayout(content);
}

function splitAroundFields(content, fields) {
  let pos = 0;
  const parts = fields.map(({ start, end }) => {
    const before = content.slice(pos, start);
    pos = end;
    return before;
  });
  return [...parts, content.slice(pos)];
}

function checkStructuredFileChange(content, output, before, after) {
  const beforeParts = splitAroundFields(content, before);
  const afterParts = splitAroundFields(output, after);
  if (before.length !== after.length || before.some((field, i) => field.keyPath !== after[i].keyPath)
    || beforeParts.some((part, i) => part !== afterParts[i])) {
    throw new AiError('SCHEMA_VIOLATION', '翻译改变了展示值之外的配置结构或内容');
  }
  if (before.some((field, i) => field.value !== after[i].value && !validateProse(field.value, after[i].value))) {
    throw new AiError('TOKEN_INTEGRITY', '翻译改变了受保护的配置值标记');
  }
}

export function assertStructuredFileChange(content, output, type, relPath) {
  checkStructuredFileChange(content, output, layout(content, type, relPath), layout(output, type, relPath));
}

export async function translateStructuredFile(content, type, relPath, translateOne) {
  const fields = layout(content, type, relPath);
  const parts = splitAroundFields(content, fields);
  const output = [];
  const segments = [];
  const translate = type === 'properties' ? translateProperty : translateScalar;
  for (const [i, field] of fields.entries()) {
    const raw = content.slice(field.start, field.end);
    const translated = await translateOne(raw, {
      namespace: `structured-${type}`, redactSource: field.value,
      translate: (source, translator) => translate(source, field.value, translator),
    });
    output.push(parts[i], translated.text);
    segments.push({
      keyPath: field.keyPath,
      original: translated.sensitive ? CONFIG_MASK : field.value,
      cached: translated.cached, sensitive: translated.sensitive === true,
    });
  }
  output.push(parts.at(-1));
  const outputContent = output.join('');
  const after = layout(outputContent, type, relPath);
  checkStructuredFileChange(content, outputContent, fields, after);
  segments.forEach((segment, i) => { segment.translated = segment.sensitive ? CONFIG_MASK : after[i].value; });
  return { segments, outputContent };
}
