// 终端/日志页：真实日志历史 + SSE 日志流 + 标准输入（需运行中 + operate）。
// 显示连接状态与丢弃计数；断线只影响视图；不显示假日志、假百分比。
import { useEffect, useMemo, useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import type { InstanceDetail, LogLine, LogsPage, Meta } from "../../api/types";
import { useAsync } from "../../app/hooks";
import { SseClient } from "../../api/sse";
import type { SseStatus } from "../../api/sse";
import { CommandBar } from "./CommandBar";
import { Button, ErrorState, Spinner } from "../../components/primitives";
import { IconRefresh } from "../../components/icons";
import { appendLogs, EMPTY_LOGS, logLevel, retainedLogs } from "./logBuffer";
import { LOG_BUFFER_SIZE } from "./logWindow";
import { LogReader } from "./LogReader";
import { LogRow } from "./LogRow";
import "./log-reader.css";

const STATUS_LABEL: Record<SseStatus, string> = {
  idle: "未订阅",
  connecting: "连接中",
  connected: "已连接",
  reconnecting: "重连中",
  closed: "已断开",
};

type WireLogLine = Partial<LogLine> & { stream?: string };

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
  const [liveLines, setLiveLines] = useState<readonly LogLine[]>(EMPTY_LOGS);
  const [streamDropped, setStreamDropped] = useState(0);
  const [streamStatus, setStreamStatus] = useState<SseStatus>("idle");
  const [streamError, setStreamError] = useState<string | null>(null);
  const [hiddenThrough, setHiddenThrough] = useState(0);
  const [level, setLevel] = useState<string>("all");
  const search = useRef<HTMLInputElement>(null);
  const logTitleRef = useRef<HTMLHeadingElement>(null);
  const locatedLineRef = useRef<HTMLDivElement>(null);
  const [sequenceInput, setSequenceInput] = useState("");
  const [sequenceError, setSequenceError] = useState(false);
  const focused = logSequence !== undefined;
  const locatedPage = located.data?.generation === generation && located.data.seq === logSequence ? located.data.page : undefined;

  const currentHistory = history.data?.generation === generation ? history.data.page : undefined;
  const historyLines = currentHistory?.items ?? EMPTY_LOGS;
  const dropped = currentHistory?.dropped ?? 0;
  const lastSeq = Math.max(historyLines.at(-1)?.seq ?? 0, liveLines.at(-1)?.seq ?? 0);
  const mergedLines = useMemo(() => retainedLogs(historyLines, liveLines, hiddenThrough),
    [historyLines, liveLines, hiddenThrough]);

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
        setLiveLines(EMPTY_LOGS);
        setStreamDropped(0);
        setHiddenThrough(0);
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
          if (typeof parsed.line !== "string" || typeof parsed.seq !== "number" || !Number.isSafeInteger(parsed.seq) || parsed.seq < 1 ||
              typeof parsed.tsMs !== "number") return;
          const line: LogLine = { seq: parsed.seq, tsMs: parsed.tsMs, line: parsed.line,
            truncated: parsed.truncated === true, level: logLevel({ ...parsed, line: parsed.line }) };
          if (batch.length === LOG_BUFFER_SIZE * 2) batch = batch.slice(-LOG_BUFFER_SIZE);
          batch.push(line);
          timer ??= setTimeout(() => {
            const incoming = batch.length > LOG_BUFFER_SIZE ? batch.slice(-LOG_BUFFER_SIZE) : batch;
            batch = [];
            timer = undefined;
            setLiveLines(current => appendLogs(current, incoming));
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
    <div className="console" onKeyDown={event => {
      if (event.defaultPrevented || event.altKey || event.shiftKey || (!event.ctrlKey && !event.metaKey) ||
          event.key.toLowerCase() !== "f" || !search.current || (event.target as Element).closest?.('[role="dialog"]')) return;
      event.preventDefault();
      search.current.focus();
      search.current.select();
    }}>
      <div className="log-heading console__toolbar">
        <h2 id="instance-logs-title" ref={logTitleRef} tabIndex={-1} className="section-title">实例日志</h2>
        {!focused && <>
          <span className={`conn conn--${streamStatus}`}>{STATUS_LABEL[streamStatus]}</span>
          {streamError && (streamStatus === "reconnecting" || streamStatus === "closed") && (
            <Button variant="secondary" onClick={() => connection.current?.retryNow()}>
              <IconRefresh size={14} /> 立即重连日志
            </Button>
          )}
          {streamError ? <span className="console__error">{streamError}</span> : null}
        </>}
        {onLocateLog && meta?.capabilities.logs ? (
          <form className="log-heading__jump" aria-label="定位日志行" onSubmit={event => {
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
            {focused ? <Button variant="ghost" onClick={() => onLocateLog()}>返回实时日志</Button> : null}
            {sequenceError ? <p className="inline-note" role="alert">请输入大于 0 的日志行号。</p> : null}
          </form>
        ) : null}
      </div>
      {generation > 0 && <p className="inline-note" role="status">日志编号已重新开始，当前仅显示本轮记录。</p>}
      {!focused && (dropped > 0 || streamDropped > 0) && <div className="console__toolbar">
        {dropped > 0 && <span>已淘汰 {dropped} 行旧日志</span>}
        {streamDropped > 0 && <span>连接跳过 {streamDropped} 行</span>}
      </div>}

      {!focused && history.status === "loading" && !currentHistory ? <Spinner label="正在读取日志历史" /> : null}
      {!focused && history.status === "error" ? <ErrorState error={history.error} onRetry={reloadHistory} compact /> : null}
      {focused && located.status === "loading" && !locatedPage ? <Spinner label="正在定位日志" /> : null}
      {focused && located.status === "error" ? <ErrorState error={located.error} onRetry={reloadLocated} compact /> : null}
      {focused && located.status === "success" && locatedPage && !locatedPage.items.some(line => line.seq === logSequence) ? (
        <p className="inline-note" role="status">当前日志缓冲没有第 {logSequence} 行。</p>
      ) : null}

      {focused ? <div className="console__log" role="log" aria-label="实例日志" aria-live="off" tabIndex={0}>
        {locatedPage?.items.map(line =>
          <LogRow key={line.seq} line={line} current={line.seq === logSequence} target={locatedLineRef} />)}
      </div> : <LogReader key={generation} logs={mergedLines} search={search} loading={history.status === "loading"}
        level={level} setLevel={setLevel}
        clear={() => setHiddenThrough(lastSeq)}
        reload={() => { setHiddenThrough(0); reloadHistory(); }} />}

      {canConsole ? <CommandBar key={`${instance.id}-${instance.isolation?.startedAtMs}`} api={api}
        instanceId={instance.id} instanceName={instance.name} canSend={canConsole} players={players} onNotify={onNotify} />
        : running ? <p className="console__hint">当前会话无法发送控制台命令。</p> : null}
    </div>
  );
}
