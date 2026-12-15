// 终端/日志页：真实日志历史 + SSE 日志流 + 标准输入（需运行中 + operate）。
// 显示连接状态与丢弃计数；断线只影响视图；不显示假日志、假百分比。
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import type { InstanceDetail, LogLine, LogsPage, Meta } from "../../api/types";
import { useAsync } from "../../app/hooks";
import { SseClient } from "../../api/sse";
import type { SseStatus } from "../../api/sse";
import { CommandBar } from "./CommandBar";
import { Button, EmptyState, ErrorState, Spinner } from "../../components/primitives";
import { IconRefresh } from "../../components/icons";


const MAX_LINES = 2000;
const STATUS_LABEL: Record<SseStatus, string> = {
  idle: "未订阅",
  connecting: "连接中",
  connected: "已连接",
  reconnecting: "重连中",
  closed: "已断开",
};

type WireLogLine = Partial<LogLine> & { stream?: string };

function logLevel(line: { line: string; level?: string; stream?: string }) {
  if (typeof line.level === "string") return line.level.toLowerCase();
  const labelled = /(?:[\s/])(INFO|WARN|ERROR|DEBUG)\]:/.exec(line.line)?.[1]?.toLowerCase();
  return labelled ?? (line.stream === "stderr" ? "error" : "info");
}

export function ConsolePanel({
  api,
  meta,
  instance,
  onNotify,
  canOperate,
  players,
  logSequence,
  onLocateLog,
}: {
  api: ApiClient;
  meta: Meta | null;
  instance: InstanceDetail;
  onNotify: (message: string) => void;
  canOperate: boolean;
  players: string[];
  logSequence?: number;
  onLocateLog?: (seq?: number) => void;
}) {
  const [generation, setGeneration] = useState(0);
  const connection = useRef<SseClient | null>(null);
  const [history, reloadHistory] = useAsync<{ generation: number; page: LogsPage }>(async () => ({
    generation, page: await api.listLogs(instance.id, { limit: 200 }),
  }), [api, instance.id, generation]);
  const [located, reloadLocated] = useAsync(async () => {
    if (logSequence === undefined) return null;
    const page = await api.listLogs(instance.id, { cursor: String(Math.max(0, logSequence - 21)), limit: 61 });
    return { seq: logSequence, page, generation };
  }, [api, instance.id, logSequence, generation]);
  const [liveLines, setLiveLines] = useState<LogLine[]>([]);
  const [streamDropped, setStreamDropped] = useState(0);
  const [streamStatus, setStreamStatus] = useState<SseStatus>("idle");
  const [streamError, setStreamError] = useState<string | null>(null);
  const [paused, setPaused] = useState<LogLine[] | null>(null);
  const [hiddenThrough, setHiddenThrough] = useState(0);
  const [level, setLevel] = useState<string>("all");
  const logRef = useRef<HTMLDivElement | null>(null);
  const logTitleRef = useRef<HTMLHeadingElement>(null);
  const locatedLineRef = useRef<HTMLDivElement>(null);
  const [sequenceInput, setSequenceInput] = useState("");
  const [sequenceError, setSequenceError] = useState(false);
  const focused = logSequence !== undefined;
  const locatedPage = located.data?.generation === generation && located.data.seq === logSequence ? located.data.page : undefined;

  const currentHistory = history.data?.generation === generation ? history.data.page : undefined;
  const historyLines = currentHistory?.items ?? [];
  const dropped = currentHistory?.dropped ?? 0;
  const lastSeq = useMemo(() => {
    const all = [...historyLines, ...liveLines];
    return all.reduce((max, line) => Math.max(max, line.seq), 0);
  }, [historyLines, liveLines]);

  useEffect(() => {
    const headers = api.authHeaders();
    let batch: LogLine[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const client = new SseClient({
      url: `/api/v1/instances/${encodeURIComponent(instance.id)}/logs/stream?fromSeq=${lastSeq > 0 ? lastSeq : 0}`,
      headers,
      baseDelayMs: 1500,
      onStatus: (status, detail) => {
        setStreamStatus(status);
        setStreamError(detail?.error ?? null);
      },
      onStreamReset: () => {
        // Sequence numbers can be reused after a daemon restart. Never
        // deduplicate the new buffer against old, pending or hidden rows.
        clearTimeout(timer);
        timer = undefined;
        batch = [];
        setLiveLines([]);
        setStreamDropped(0);
        setHiddenThrough(0);
        setPaused(null);
        setGeneration(value => value + 1);
      },
      onMessage: (message) => {
        try {
          if (message.event === "stream.dropped") {
            const { dropped } = JSON.parse(message.data) as { dropped?: number };
            if (typeof dropped === "number" && Number.isSafeInteger(dropped) && dropped > 0) setStreamDropped((count) => count + dropped);
            return;
          }
          if (message.event !== "log.line") return;
          const payload = JSON.parse(message.data) as WireLogLine & { data?: WireLogLine };
          const parsed = payload.data ?? payload;
          if (typeof parsed.line !== "string" || typeof parsed.seq !== "number" || typeof parsed.tsMs !== "number") return;
          const line: LogLine = { seq: parsed.seq, tsMs: parsed.tsMs, line: parsed.line,
            level: logLevel({ ...parsed, line: parsed.line }) };
          if (batch.length === MAX_LINES) batch.shift();
          batch.push(line);
          timer ??= setTimeout(() => {
            const incoming = batch;
            batch = [];
            timer = undefined;
            setLiveLines(current => [...current, ...incoming].slice(-MAX_LINES));
          }, 80);
        } catch {
          /* 非日志事件忽略 */
        }
      },
    });
    connection.current = client;
    client.start();
    return () => { connection.current = null; client.stop(); clearTimeout(timer); };
    // lastSeq 只用于首次 fromSeq；连接建立后由 SSE 自己维护 Last-Event-ID。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [instance.id, api]);

  const mergedLines = useMemo(() => {
    const seen = new Set<number>();
    const merged: LogLine[] = [];
    for (const line of [...historyLines, ...liveLines]) {
      if (line.seq <= hiddenThrough || seen.has(line.seq)) continue;
      seen.add(line.seq);
      merged.push(line);
    }
    merged.sort((a, b) => a.seq - b.seq);
    return merged.slice(-MAX_LINES);
  }, [historyLines, liveLines, hiddenThrough]);
  const lines = useMemo(() => (paused ?? mergedLines).filter(line => level === "all" || logLevel(line) === level),
    [paused, mergedLines, level]);
  const latest = lines.at(-1)?.seq;
  const waiting = paused ? mergedLines.filter(line => line.seq > (paused.at(-1)?.seq ?? 0)).length : 0;
  useLayoutEffect(() => {
    if (paused || focused) return;
    const node = logRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [latest, lines.length, paused, focused, level]);

  useEffect(() => {
    setSequenceInput(logSequence === undefined ? "" : String(logSequence));
    setSequenceError(false);
  }, [logSequence]);

  useEffect(() => {
    if (!focused || located.status === "loading" || (located.status === "success" && !locatedPage)) return;
    const target = locatedLineRef.current ?? logTitleRef.current;
    target?.scrollIntoView?.({ block: "nearest" });
    target?.focus({ preventScroll: true });
  }, [focused, logSequence, located.status, locatedPage]);

  const running = instance.state === "running";
  const canConsole = canOperate && Boolean(meta?.capabilities.console) && running;

  return (
    <div className="console">
      <h2 id="instance-logs-title" ref={logTitleRef} tabIndex={-1} className="section-title">实例日志</h2>
      {onLocateLog && meta?.capabilities.logs ? (
        <form className="instance-section-links" aria-label="定位日志行" onSubmit={event => {
          event.preventDefault();
          const raw = sequenceInput.trim();
          const seq = Number(raw);
          const valid = /^\d+$/.test(raw) && Number.isSafeInteger(seq) && seq > 0;
          setSequenceError(!valid);
          if (valid) {
            if (seq === logSequence) reloadLocated();
            else onLocateLog(seq);
          }
        }}>
          <label className="console__filter">
            日志行号
            <input className="field__input instance-log-sequence" inputMode="numeric" value={sequenceInput}
              onChange={event => { setSequenceInput(event.target.value); setSequenceError(false); }} aria-invalid={sequenceError || undefined} />
          </label>
          <Button variant="secondary" type="submit">跳转到行</Button>
          {focused ? <Button variant="ghost" onClick={() => { setPaused(null); onLocateLog(); }}>返回实时日志</Button> : null}
          {sequenceError ? <p className="inline-note" role="alert">请输入大于 0 的日志行号。</p> : null}
        </form>
      ) : null}
      {generation > 0 && <p className="inline-note" role="status">日志编号已重新开始，当前仅显示本轮记录。</p>}
      {!focused ? (
      <div className="console__toolbar">
        <span className={`conn conn--${streamStatus}`}>{STATUS_LABEL[streamStatus]}</span>
        {streamError && (streamStatus === "reconnecting" || streamStatus === "closed") && (
          <Button variant="secondary" onClick={() => connection.current?.retryNow()}>
            <IconRefresh size={14} /> 立即重连日志
          </Button>
        )}
        {streamError ? <span className="console__error">{streamError}</span> : null}
        <label className="console__filter">
          级别
          <select value={level} onChange={(event) => setLevel(event.target.value)}>
            <option value="all">全部</option>
            <option value="info">info</option>
            <option value="warn">warn</option>
            <option value="error">error</option>
            <option value="debug">debug</option>
          </select>
        </label>
        {dropped > 0 && <span className="console__meta">已淘汰 {dropped} 行旧日志</span>}
        {streamDropped > 0 && <span className="console__meta">连接跳过 {streamDropped} 行</span>}
        <span className="console__spacer" />
        <Button variant="ghost" onClick={() => setPaused(paused ? null : mergedLines)}>
          {paused ? "回到底部" : "暂停跟随"}{waiting ? ` · ${waiting} 条新日志` : ""}
        </Button>
        <Button variant="ghost" onClick={() => { setPaused(null); setHiddenThrough(0); reloadHistory(); }} title="重新读取历史日志">
          <IconRefresh size={14} /> 刷新历史
        </Button>
        <Button variant="ghost" onClick={() => { setPaused(null); setHiddenThrough(lastSeq); }} title="仅清空本页视图，不影响服务器日志">
          清空视图
        </Button>
      </div>
      ) : null}

      {!focused && history.status === "loading" && !currentHistory ? <Spinner label="正在读取日志历史" /> : null}
      {!focused && history.status === "error" ? <ErrorState error={history.error} onRetry={reloadHistory} compact /> : null}
      {focused && located.status === "loading" && !locatedPage ? <Spinner label="正在定位日志" /> : null}
      {focused && located.status === "error" ? <ErrorState error={located.error} onRetry={reloadLocated} compact /> : null}
      {focused && located.status === "success" && locatedPage && !locatedPage.items.some(line => line.seq === logSequence) ? (
        <p className="inline-note" role="status">当前日志缓冲没有第 {logSequence} 行。</p>
      ) : null}

      <div className="console__log" ref={logRef} role="log" aria-label="实例日志" aria-live={focused || paused ? "off" : "polite"} tabIndex={0}
        onScroll={e => {
          const node = e.currentTarget;
          if (!focused && !paused && node.scrollHeight - node.scrollTop - node.clientHeight > 32) setPaused(mergedLines);
        }}>
        {!focused && lines.length === 0 && history.status !== "loading" ? (
          <EmptyState title="暂无日志" description="当前视图没有匹配的日志。可切换级别或刷新历史。" />
        ) : null}
        {(focused ? locatedPage?.items ?? [] : lines).map((line) => (
          <div key={line.seq} className={`logline logline--${logLevel(line)}`}
            aria-current={focused && line.seq === logSequence ? "location" : undefined}
            tabIndex={focused && line.seq === logSequence ? -1 : undefined}
            ref={focused && line.seq === logSequence ? locatedLineRef : undefined}>
            <span className="logline__seq">{line.seq}</span>
            <span className="logline__ts">{new Date(line.tsMs).toLocaleTimeString()}</span>
            <span className="logline__level">{logLevel(line)}</span>
            <span className="logline__text">{line.line}</span>
          </div>
        ))}
      </div>

      {canConsole ? <CommandBar key={`${instance.id}-${instance.isolation?.startedAtMs}`} api={api}
        instanceId={instance.id} instanceName={instance.name} canSend={canConsole} players={players} onNotify={onNotify} />
        : running ? <p className="console__hint">当前会话无法发送控制台命令。</p> : null}
    </div>
  );
}
