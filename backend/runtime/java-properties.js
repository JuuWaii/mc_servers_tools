import { SENSITIVE_CONFIG_KEY } from './config-structured-text.js';

const JAVA_PROP_SEP = /[=: \t\f]/;

export function unescapeJava(value) {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch !== '\\') { out += ch; continue; }
    const next = value[++i];
    if (next === undefined) break;
    if (next === 'u') {
      const hex = value.slice(i + 1, i + 5);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) { out += String.fromCharCode(parseInt(hex, 16)); i += 4; continue; }
      out += 'u';
    } else if (next === 't') out += '\t';
    else if (next === 'n') out += '\n';
    else if (next === 'r') out += '\r';
    else if (next === 'f') out += '\f';
    else out += next;
  }
  return out;
}

/** Logical Java-properties blocks preserving physical lines/continuations. */
export function parsePropertiesBlocks(text) {
  const newline = text.includes('\r\n') ? '\r\n' : text.includes('\r') ? '\r' : '\n';
  const lines = text.split(/\r\n|\n|\r/);
  const trailingNewline = /(?:\r\n|\n|\r)$/.test(text);
  if (trailingNewline && lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const start = i;
    const physical = lines[i];
    if (/^[ \t\f]*(?:[#!]|$)/.test(physical)) {
      blocks.push({ kind: 'raw', lines: [physical] });
      i += 1;
      continue;
    }
    let logical = physical;
    let trailingBackslashes = (logical.match(/\\+$/) ?? [''])[0].length;
    while (trailingBackslashes % 2 === 1 && i + 1 < lines.length) {
      logical = logical.slice(0, -1);
      i += 1;
      logical += lines[i].replace(/^[ \t\f]+/, '');
      trailingBackslashes = (logical.match(/\\+$/) ?? [''])[0].length;
    }
    i += 1;
    const body = logical.replace(/^[ \t\f]+/, '');
    let keyEnd = 0;
    let escaped = false;
    for (; keyEnd < body.length; keyEnd++) {
      const ch = body[keyEnd];
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (JAVA_PROP_SEP.test(ch)) break;
    }
    const rawKey = body.slice(0, keyEnd);
    const rest = body.slice(keyEnd).replace(/^[ \t\f]*[=:]?[ \t\f]*/, '');
    const keyCanon = unescapeJava(rawKey);
    blocks.push({ kind: 'prop', line: start + 1, keyCanon, rawKey, rawValue: body.slice(keyEnd), rawLines: lines.slice(start, i), value: rest, sensitive: SENSITIVE_CONFIG_KEY.test(keyCanon) });
  }
  return { blocks, newline, trailingNewline };
}

/** Detailed blocks (raw key/value) shared by config validation and startup security. */
export function parseJavaPropertiesDetailed(text) {
  return parsePropertiesBlocks(text);
}

/** Shared Java-properties parser used by config validation and startup security. */
export function parseJavaProperties(text) {
  const { blocks } = parsePropertiesBlocks(text);
  const map = new Map();
  for (const block of blocks) {
    if (block.kind !== 'prop') continue;
    map.set(block.keyCanon, unescapeJava(block.value));
  }
  return map;
}

export function serializeBlocks(parsed) {
  const lines = [];
  for (const block of parsed.blocks) {
    if (block.kind === 'raw') lines.push(...block.lines);
    else lines.push(...block.rawLines);
  }
  return lines.join(parsed.newline) + (parsed.trailingNewline ? parsed.newline : '');
}
