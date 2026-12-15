import type { LogLine } from "../../api/types";

export const LOG_BUFFER_SIZE = 2000;
export const LOG_WINDOW_SIZE = 160;

// The console supplies a deduplicated snapshot in ascending sequence order.
// Clearing, level filtering and stream generations stay with the caller.
function lowerBound(from: number, end: number, seq: number, at: (index: number) => number) {
  while (from < end) {
    const middle = Math.floor((from + end) / 2);
    if (at(middle) < seq) from = middle + 1;
    else end = middle;
  }
  return from;
}

/**
 * Page zero follows the tail, or centers an exact hit. On a paused snapshot,
 * keep focusSeq fixed and pass back previousPage/nextPage. Partial pages at
 * either end never repeat rows. [start, end) is relative to the retained rows.
 */
export function logWindow(lines: readonly LogLine[], focusSeq: number | null = null, page = 0) {
  const offset = Math.max(0, lines.length - LOG_BUFFER_SIZE);
  const total = lines.length - offset;
  let focus = -1;
  if (focusSeq !== null) {
    const index = lowerBound(offset, lines.length, focusSeq, i => lines[i]!.seq);
    if (lines[index]?.seq === focusSeq) focus = index - offset;
  }

  const tail = Math.max(0, total - LOG_WINDOW_SIZE);
  const anchor = focus < 0 ? tail : Math.min(tail, Math.max(0, focus - LOG_WINDOW_SIZE / 2));
  const firstPage = -Math.ceil(anchor / LOG_WINDOW_SIZE);
  const lastPage = Math.ceil((tail - anchor) / LOG_WINDOW_SIZE);
  const current = Number.isSafeInteger(page) ? Math.min(lastPage, Math.max(firstPage, page)) : 0;
  // Clip only the visible range, not the stride from the anchor.
  const origin = anchor + current * LOG_WINDOW_SIZE;
  const start = Math.max(0, origin);
  const end = Math.min(total, origin + LOG_WINDOW_SIZE);
  return {
    lines: lines.length <= LOG_WINDOW_SIZE ? lines : lines.slice(offset + start, offset + end),
    start, end, total,
    previousPage: current > firstPage ? current - 1 : null,
    nextPage: current < lastPage ? current + 1 : null,
    focusIndex: focus >= start && focus < end ? focus - start : -1,
  };
}

const NO_MATCHES: readonly number[] = Object.freeze([]);

// Search only on demand. Keep sequence numbers, never a second copy of the text.
export function logMatches(lines: readonly LogLine[], query: string): readonly number[] {
  if (!query) return NO_MATCHES;
  const needle = query.toLowerCase();
  const matches: number[] = [];
  for (let i = Math.max(0, lines.length - LOG_BUFFER_SIZE); i < lines.length; i++) {
    const row = lines[i]!;
    if (row.line.toLowerCase().includes(needle)) matches.push(row.seq);
  }
  return matches.length ? matches : NO_MATCHES;
}

/** Strictly next/previous hit, wrapping even if the old selection was filtered out. */
export function nextLogMatch(matches: readonly number[], currentSeq: number | null, direction: 1 | -1 = 1): number | null {
  if (!matches.length) return null;
  if (currentSeq === null) return direction === 1 ? matches[0]! : matches[matches.length - 1]!;
  const index = lowerBound(0, matches.length, currentSeq, i => matches[i]!);
  if (direction === -1) return matches[index - 1] ?? matches[matches.length - 1]!;
  return matches[matches[index] === currentSeq ? index + 1 : index] ?? matches[0]!;
}
