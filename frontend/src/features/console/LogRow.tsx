import { memo, type RefObject } from "react";
import type { LogLine } from "../../api/types";
import { logLevel } from "./logBuffer";

const time = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });

function highlight(text: string, needle: string) {
  if (!needle) return text;
  const folded = text.toLowerCase();
  const at = folded.indexOf(needle);
  if (at < 0) return text;
  let start = at;
  let end = at + needle.length;
  // Some characters expand when lowercased. Map the hit back to the original
  // string without ever treating query or server text as markup or a pattern.
  if (folded.length !== text.length) {
    let original = 0;
    let lower = 0;
    for (const letter of text) {
      const next = lower + letter.toLowerCase().length;
      if (lower <= at && next > at) start = original;
      original += letter.length;
      if (next >= at + needle.length) { end = original; break; }
      lower = next;
    }
  }
  return <>{text.slice(0, start)}<mark>{text.slice(start, end)}</mark>{text.slice(end)}</>;
}

export const LogRow = memo(function LogRow({ line, current, needle = "", target }: {
  line: LogLine;
  current: boolean;
  needle?: string;
  target?: RefObject<HTMLDivElement | null>;
}) {
  const level = logLevel(line);
  const valid = Number.isFinite(line.tsMs) && Math.abs(line.tsMs) <= 8.64e15;
  return (
    <div className={`logline logline--${level}`}
      aria-current={current ? "location" : undefined}
      tabIndex={current ? -1 : undefined}
      ref={current ? target : undefined}>
      <span className="logline__seq">{line.seq}</span>
      <span className="logline__ts">{valid ? time.format(line.tsMs) : "—"}</span>
      <span className="logline__level">{level}</span>
      <span className="logline__text">{highlight(line.line, needle)}
        {line.truncated && <span className="logline__clipped">已截断</span>}
      </span>
    </div>
  );
});
