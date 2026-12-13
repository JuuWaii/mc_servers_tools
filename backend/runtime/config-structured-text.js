import { createRequire } from 'node:module';
import { ERRORS } from '../core/errors.js';

// Java properties also use the mask/key constants. Resolve each parser only
// on the first edit of its format, without making configuration reads async.
const require = createRequire(import.meta.url);

export const SENSITIVE_CONFIG_KEY = /(pass(word)?|secret|token|api[-_]?key|private[-_]?key|credential)/i;
export const CONFIG_MASK = '***REDACTED***';
export const STRUCTURED_TEXT_EXTENSIONS = new Set(['.yml', '.yaml', '.toml']);
const QUOTED_MASK = JSON.stringify(CONFIG_MASK);
const MAX_DEPTH = 64;

function printablePath(segments) {
  return segments.map((segment, i) => (typeof segment === 'number' ? `[${segment}]` : `${i ? '.' : ''}${segment}`)).join('');
}

function documentError(code, message, line = 0, column = 0) {
  return ERRORS.BAD_REQUEST('配置无法安全编辑', { errors: [{ code, message, line, column }] });
}

function validateDepth(segments) {
  if (segments.length > MAX_DEPTH) throw documentError('CONFIG_NESTING_LIMIT', '配置嵌套层级超过上限');
}

function yamlLayout(source, fields, groups) {
  const { isAlias, isMap, isScalar, isSeq, LineCounter, parseDocument, visit } = require('yaml');
  const counter = new LineCounter();
  const doc = parseDocument(source, { keepSourceTokens: true, lineCounter: counter, prettyErrors: false, strict: true, uniqueKeys: true });
  const diagnostic = doc.errors[0] ?? doc.warnings[0];
  if (diagnostic) {
    const { line, col } = counter.linePos(diagnostic.pos[0]);
    throw documentError('YAML_PARSE_FAILED', 'YAML 语法或标签校验失败（内容不回显）', line, col);
  }
  visit(doc, (_, node) => {
    if (isAlias(node) || node.anchor || node.tag) {
      throw documentError('YAML_REDACTION_UNSUPPORTED', 'YAML 锚点、别名和显式标签无法安全脱敏');
    }
  });
  function scan(node, parent, sequences = []) {
    validateDepth(parent);
    if (isMap(node)) {
      for (const pair of node.items) {
        if (!isScalar(pair.key) || typeof pair.key.value !== 'string') {
          throw documentError('YAML_REDACTION_UNSUPPORTED', 'YAML 配置键必须是字符串');
        }
        const key = pair.key.value;
        const segments = [...parent, key];
        if (!SENSITIVE_CONFIG_KEY.test(key)) {
          scan(pair.value, segments, sequences);
          continue;
        }
        const colon = pair.srcToken?.sep?.find((token) => token.type === 'map-value-ind');
        if (!colon || !pair.value?.range) {
          throw documentError('YAML_REDACTION_UNSUPPORTED', 'YAML 敏感字段需要显式键值分隔符');
        }
        const start = colon.offset + 1;
        let end = pair.value.range[1];
        if (pair.value.range[0] === end) end = start;
        if (end < start) throw documentError('YAML_REDACTION_UNSUPPORTED', '无法确定 YAML 敏感值边界');
        if (end > start && source[end - 1] === '\n') end -= source[end - 2] === '\r' ? 2 : 1;
        fields.push({ segments, start, end, sequences, marker: ` ${QUOTED_MASK}` });
      }
    } else if (isSeq(node)) {
      const key = JSON.stringify(parent);
      groups.set(key, [node.range.slice(0, 2)]);
      for (const [i, value] of node.items.entries()) scan(value, [...parent, i], [...sequences, key]);
    }
  }
  scan(doc.contents, []);
}

function tomlLayout(source, fields, groups) {
  const { parseTOML } = require('toml-eslint-parser');
  let ast;
  try {
    ast = parseTOML(source);
  } catch (error) {
    throw documentError('TOML_PARSE_FAILED', 'TOML 语法校验失败（内容不回显）', error.lineNumber ?? 0, error.column ?? 0);
  }
  function entries(items, parent, sequences) {
    for (const item of items) {
      const segments = [...parent, ...item.key.keys.map((key) => key.name ?? key.value)];
      validateDepth(segments);
      if (segments.some((segment) => typeof segment === 'string' && SENSITIVE_CONFIG_KEY.test(segment))) {
        const [start, end] = item.value.range;
        fields.push({ segments, start, end, sequences, marker: QUOTED_MASK });
      } else {
        scanValue(item.value, segments, sequences);
      }
    }
  }
  function scanValue(node, parent, sequences) {
    validateDepth(parent);
    if (node.type === 'TOMLInlineTable') entries(node.body, parent, sequences);
    if (node.type === 'TOMLArray') {
      const key = JSON.stringify(parent);
      groups.set(key, [node.range]);
      for (const [i, value] of node.elements.entries()) scanValue(value, [...parent, i], [...sequences, key]);
    }
  }
  for (const node of ast.body[0].body) {
    if (node.type === 'TOMLTable') {
      const parent = node.resolvedKey;
      const sequences = [];
      validateDepth(parent);
      for (const [i, segment] of parent.entries()) {
        if (typeof segment !== 'number') continue;
        const key = JSON.stringify(parent.slice(0, i));
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(node.range);
        sequences.push(key);
      }
      entries(node.body, parent, sequences);
    } else {
      entries([node], [], []);
    }
  }
}

function render(source, fields, replacement, start = 0, end = source.length) {
  const parts = [];
  let pos = start;
  for (const field of fields) {
    parts.push(source.slice(pos, field.start), replacement(field));
    pos = field.end;
  }
  parts.push(source.slice(pos, end));
  return parts.join('');
}

function layout(source, ext) {
  if (source.includes('\0')) throw documentError('CONFIG_NUL', '包含 NUL 字符');
  const fields = [];
  const groups = new Map();
  try {
    if (ext === '.toml') tomlLayout(source, fields, groups);
    else yamlLayout(source, fields, groups);
  } catch (error) {
    if (error.code === 'BAD_REQUEST') throw error;
    throw documentError('CONFIG_PARSE_FAILED', '配置解析失败（内容不回显）');
  }
  const byPath = new Map();
  const groupFields = new Map();
  fields.sort((a, b) => a.start - b.start);
  for (const field of fields) {
    byPath.set(JSON.stringify(field.segments), field);
    for (const key of field.sequences) {
      if (!groupFields.has(key)) groupFields.set(key, []);
      groupFields.get(key).push(field);
    }
  }
  const masked = (field) => field.marker;
  const signatures = new Map();
  for (const [key, secretFields] of groupFields) {
    let cursor = 0;
    const spans = groups.get(key).map(([start, end]) => {
      const contained = [];
      while (cursor < secretFields.length && secretFields[cursor].start < end) contained.push(secretFields[cursor++]);
      return render(source, contained, masked, start, end);
    });
    signatures.set(key, JSON.stringify(spans));
  }
  return { fields, byPath, signatures };
}

export function maskStructuredConfig(source, ext) {
  const { fields } = layout(source, ext);
  const masked = render(source, fields, (field) => field.marker);
  if (fields.length) {
    const checked = layout(masked, ext);
    if (checked.fields.length !== fields.length || checked.fields.some((field, i) =>
      JSON.stringify(field.segments) !== JSON.stringify(fields[i].segments) || masked.slice(field.start, field.end) !== field.marker)) {
      throw documentError('CONFIG_REDACTION_FAILED', '无法验证配置脱敏边界');
    }
  }
  return { raw: masked, redactedKeys: fields.map(({ segments }) => printablePath(segments)) };
}

export function restoreStructuredConfig(current, incoming, ext) {
  const original = layout(current, ext);
  const next = layout(incoming, ext);
  if (original.byPath.size !== next.byPath.size || [...original.byPath.keys()].some((key) => !next.byPath.has(key))) {
    throw documentError('SECRET_STRUCTURE_CHANGED', '敏感字段不能新增、删除或移动');
  }
  for (const [key, signature] of original.signatures) {
    if (next.signatures.get(key) !== signature) {
      throw documentError('SECRET_ARRAY_READ_ONLY', '包含敏感字段的数组需要原样保留');
    }
  }
  const restored = render(incoming, next.fields, (field) => {
    if (incoming.slice(field.start, field.end) !== field.marker) {
      throw documentError('SECRET_EDIT_UNSUPPORTED', '请原样保留敏感字段的脱敏占位');
    }
    const saved = original.byPath.get(JSON.stringify(field.segments));
    return current.slice(saved.start, saved.end);
  });
  const checked = layout(restored, ext);
  if (checked.byPath.size !== original.byPath.size || [...original.byPath].some(([key, field]) => {
    const witness = checked.byPath.get(key);
    return !witness || restored.slice(witness.start, witness.end) !== current.slice(field.start, field.end);
  })) {
    throw documentError('SECRET_STRUCTURE_CHANGED', '无法核对敏感字段的还原边界');
  }
  return restored;
}
