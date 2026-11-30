/**
 * Token protection for AI translation (R7).
 * Protected spans are replaced by opaque sentinels before any text leaves the
 * process, then restored verbatim. Failure is closed: a translation that
 * drops, duplicates or rewrites a sentinel is rejected and never written.
 */

const SENTINEL = (i) => `⟦T${i}⟧`;
const SENTINEL_RE = /⟦T(\d+)⟧/g;

/** Ordered protection rules. First match at a position wins; overlapping matches are skipped. */
const RULES = [
  { kind: 'url', re: /https?:\/\/[^\s"'`<>|]+/y },
  { kind: 'regex', probe: probeSlashRegex },
  { kind: 'command', probe: probeCommand },
  { kind: 'placeholder', re: /%(\d+\$)?[sdf]|%%/y },
  { kind: 'placeholder', re: /\$\{[^}\n]+\}|\{\{[^}\n]+\}\}/y },
  { kind: 'placeholder', re: /\{\d+(?:,\s*[a-z]+)?\}|\{[A-Za-z_][\w]*\}/y },
  { kind: 'color', re: /[§&][0-9a-fk-orx]/iy },
  { kind: 'format', re: /<\/?[A-Za-z][\w:-]*(?::[^<>\n]+)?>/y },
  { kind: 'path', re: /(?:~|\.{1,2})?\/[^\s"'`<>|]+/y },
  { kind: 'path', re: /[A-Za-z]:\\[^\s"'`<>|]+/y },
  { kind: 'path', re: /(?:\.{1,2}\/)?[\w.-]+(?:\/[\w.-]+)+\.[A-Za-z0-9]{1,8}\b/y },
  { kind: 'code', re: /`[^`\n]+`/y },
];

/** `/pattern/flags` — a slash-delimited regex with a closing slash and valid flags. */
function probeSlashRegex(text, i) {
  if (text[i] !== '/') return 0;
  let j = i + 1;
  let escaped = false;
  while (j < text.length && text[j] !== '\n') {
    if (escaped) escaped = false;
    else if (text[j] === '\\') escaped = true;
    else if (text[j] === '/') {
      let k = j + 1;
      while (k < text.length && /[gimsuy]/.test(text[k])) k++;
      return k - i;
    }
    j++;
  }
  return 0;
}

/** `/give @p minecraft:diamond 1` — command token whose arguments stop at whitespace or CJK. */
function probeCommand(text, i) {
  if (text[i] !== '/') return 0;
  const head = /^\/([A-Za-z][\w:.-]*)/.exec(text.slice(i));
  if (!head) return 0;
  let end = i + head[0].length;
  while (end < text.length) {
    const ch = text[end];
    if (/[\s\u4e00-\u9fff]/.test(ch)) break;
    end++;
  }
  return end - i;
}

/**
 * Split text into protected spans and translatable spans.
 * @param {string} text
 * @returns {{spans: Array<{start:number,end:number,text:string,kind:string}>}}
 */
export function findProtectedSpans(text) {
  const spans = [];
  let i = 0;
  while (i < text.length) {
    let best = null;
    for (const rule of RULES) {
      let len = 0;
      if (rule.probe) {
        len = rule.probe(text, i);
      } else {
        rule.re.lastIndex = i;
        const m = rule.re.exec(text);
        if (m && m.index === i) len = m[0].length;
      }
      if (len > 0) {
        best = { start: i, end: i + len, text: text.slice(i, i + len), kind: rule.kind };
        break;
      }
    }
    if (best) {
      spans.push(best);
      i = best.end;
    } else {
      i++;
    }
  }
  return { spans };
}

/**
 * Mask protected spans into sentinels, returning the prose-only text.
 * @param {string} text
 */
export function maskText(text, spans = findProtectedSpans(text).spans) {
  if (spans.length === 0) return { masked: text, tokens: [], spans };
  let out = '';
  let cursor = 0;
  const tokens = [];
  spans.forEach((span, index) => {
    out += text.slice(cursor, span.start);
    out += SENTINEL(index);
    tokens.push({ index, ...span });
    cursor = span.end;
  });
  out += text.slice(cursor);
  return { masked: out, tokens, spans };
}

/**
 * Restore sentinels. Fails closed when any sentinel is missing, duplicated or
 * out of range: the caller must not write a partially translated result.
 * @param {string} translated masked translation produced by a model or cache
 * @param {Array<{text:string,kind:string}>} tokens
 */
export function unmaskText(translated, tokens, { encodeLiteral = (text) => text, preserveOrder = false } = {}) {
  const seen = new Map();
  let bad = null;
  let replaced = '';
  let cursor = 0;
  SENTINEL_RE.lastIndex = 0;
  let m;
  while ((m = SENTINEL_RE.exec(translated)) !== null) {
    const index = Number(m[1]);
    if (!tokens[index]) { bad = `sentinel-out-of-range:${index}`; break; }
    if (seen.has(index)) { bad = `sentinel-duplicated:${index}`; break; }
    if (preserveOrder && index !== seen.size) { bad = `sentinel-reordered:${index}`; break; }
    seen.set(index, true);
    replaced += encodeLiteral(translated.slice(cursor, m.index), replaced.length === 0) + tokens[index].text;
    cursor = m.index + m[0].length;
  }
  if (bad) return { ok: false, reason: bad };
  for (let i = 0; i < tokens.length; i++) {
    if (!seen.has(i)) return { ok: false, reason: `sentinel-missing:${i}` };
  }
  replaced += encodeLiteral(translated.slice(cursor), replaced.length === 0);
  return { ok: true, text: replaced };
}

/**
 * Translate one string: mask, call the translator on prose, validate, restore.
 * `translator(maskedText)` must return the translated masked text (sentinels preserved).
 * Returns `{ok:true,text}` or `{ok:false,reason}`; never throws for translation defects.
 */
export async function translateProtected(source, translator) {
  const { masked, tokens } = maskText(source);
  if (tokens.length > 0 && tokens.reduce((n, token) => n + token.text.length, 0) === source.length) {
    return { ok: true, text: source, skipped: true };
  }
  const translatedMasked = await translator(masked);
  if (typeof translatedMasked !== 'string') return { ok: false, reason: 'translator-non-string' };
  const restored = unmaskText(translatedMasked, tokens);
  if (!restored.ok) return restored;
  return { ok: true, text: restored.text, tokens: tokens.length };
}

export { SENTINEL, SENTINEL_RE };
