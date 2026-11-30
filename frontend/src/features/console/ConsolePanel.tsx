// 终端/日志页：真实日志历史 + SSE 日志流 + 标准输入（需运行中 + operate）。
// 显示连接状态与丢弃计数；断线只影响视图；不显示假日志、假百分比。
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { ApiClient } from "../../api/client";
import type { InstanceDetail, LogLine, LogsPage, Meta } from "../../api/types";
import { useAsync } from "../../app/hooks";
import { SseClient } from "../../api/sse";
import type { SseStatus } from "../../api/sse";
import { describeApiError } from "../../api/errors";
import { Button, EmptyState, ErrorState, Spinner } from "../../components/primitives";
import { IconRefresh, IconTerminal } from "../../components/icons";
import { completeCommand, getCommandCompletion } from "./command-completion";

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
  const [history, reloadHistory] = useAsync<LogsPage>(() => api.listLogs(instance.id, { limit: 200 }), [instance.id]);
  const [located, reloadLocated] = useAsync(async () => {
    if (logSequence === undefined) return null;
    const page = await api.listLogs(instance.id, { cursor: String(Math.max(0, logSequence - 21)), limit: 61 });
    return { seq: logSequence, page };
  }, [api, instance.id, logSequence]);
  const [liveLines, setLiveLines] = useState<LogLine[]>([]);
  const [streamDropped, setStreamDropped] = useState(0);
  const [streamStatus, setStreamStatus] = useState<SseStatus>("idle");
  const [streamError, setStreamError] = useState<string | null>(null);
  const [follow, setFollow] = useState(true);
  const [level, setLevel] = useState<string>("all");
  const [command, setCommand] = useState("");
  const [completion, setCompletion] = useState<ReturnType<typeof getCommandCompletion> | null>(null);
  const [choice, setChoice] = useState(0);
  const commandInput = useRef<HTMLInputElement>(null);
  const pendingCaret = useRef<number | null>(null);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<unknown>(null);
  const logRef = useRef<HTMLDivElement | null>(null);
  const logTitleRef = useRef<HTMLHeadingElement>(null);
  const locatedLineRef = useRef<HTMLDivElement>(null);
  const [sequenceInput, setSequenceInput] = useState("");
  const [sequenceError, setSequenceError] = useState(false);
  const focused = logSequence !== undefined;
  const locatedPage = located.data?.seq === logSequence ? located.data?.page : undefined;

  const historyLines = history.data?.items ?? [];
  const dropped = history.data?.dropped ?? 0;
  const lastSeq = useMemo(() => {
    const all = [...historyLines, ...liveLines];
    return all.reduce((max, line) => Math.max(max, line.seq), 0);
  }, [historyLines, liveLines]);

  useEffect(() => {
    const headers = api.authHeaders();
    const client = new SseClient({
      url: `/api/v1/instances/${encodeURIComponent(instance.id)}/logs/stream?fromSeq=${lastSeq > 0 ? lastSeq : 0}`,
      headers,
      baseDelayMs: 1500,
      onStatus: (status, detail) => {
        setStreamStatus(status);
        setStreamError(detail?.error ?? null);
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
          setLiveLines((current) => [...current, line].slice(-MAX_LINES));
        } catch {
          /* 非日志事件忽略 */
        }
      },
    });
    client.start();
    return () => client.stop();
    // lastSeq 只用于首次 fromSeq；连接建立后由 SSE 自己维护 Last-Event-ID。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [instance.id, api]);

  const lines = useMemo(() => {
    const seen = new Set<number>();
    const merged: LogLine[] = [];
    for (const line of [...historyLines, ...liveLines]) {
      if (seen.has(line.seq)) continue;
      seen.add(line.seq);
      merged.push(line);
    }
    merged.sort((a, b) => a.seq - b.seq);
    return merged.filter((line) => level === "all" || logLevel(line) === level);
  }, [historyLines, liveLines, level]);

  useEffect(() => {
    if (!follow || focused) return;
    const node = logRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [lines.length, follow, focused]);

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

  useLayoutEffect(() => {
    if (pendingCaret.current === null) return;
    const caret = pendingCaret.current;
    pendingCaret.current = null;
    commandInput.current?.focus();
    commandInput.current?.setSelectionRange(caret, caret);
  });

  function applyCompletion(selected: string, selection: ReturnType<typeof getCommandCompletion>) {
    const result = completeCommand(command, selection, selected);
    pendingCaret.current = result.caret;
    setCommand(result.value);
    setCompletion(null);
  }

  function handleCommandKey(event: KeyboardEvent<HTMLInputElement>) {
    if (completion && (event.key === "Escape" || event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      if (event.key === "Escape") setCompletion(null);
      else setChoice((index) => (index + (event.key === "ArrowDown" ? 1 : -1) + completion.options.length) % completion.options.length);
      return;
    }
    if (event.shiftKey || (event.key !== "Tab" && event.key !== "Enter")) return;
    if (completion) {
      event.preventDefault();
      const selected = completion.options[choice];
      if (selected) applyCompletion(selected, completion);
      return;
    }
    if (event.key !== "Tab") return;
    const next = getCommandCompletion(command, event.currentTarget.selectionStart ?? command.length, players);
    if (next.options.length === 0) return;
    event.preventDefault();
    const [candidate] = next.options;
    if (next.options.length === 1 && candidate) {
      applyCompletion(candidate, next);
    } else {
      setCompletion(next);
      setChoice(0);
    }
  }

  async function sendCommand() {
    const text = command.trim();
    if (!text || sending) return;
    setSending(true);
    setSendError(null);
    try {
      const result = await api.sendConsole(instance.id, text.replace(/^\//, ""));
      if (result?.accepted === false) throw new Error("后端未接受该命令");
      setCommand("");
      setCompletion(null);
      onNotify("命令已提交；回显来自服务端日志流（不做本地假回显）。");
    } catch (caught) {
      setSendError(caught);
    } finally {
      setSending(false);
    }
  }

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
          {focused ? <Button variant="ghost" onClick={() => onLocateLog()}>返回实时日志</Button> : null}
          {sequenceError ? <p className="inline-note" role="alert">请输入大于 0 的日志行号。</p> : null}
        </form>
      ) : null}
      {!focused ? (
      <div className="console__toolbar">
        <span className={`conn conn--${streamStatus}`}>{STATUS_LABEL[streamStatus]}</span>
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
        <span className="console__meta">已丢弃 {dropped} 行</span>
        <span className="console__meta">{streamDropped > 0 ? `本连接跳过 ${streamDropped} 行 · ` : ""}缓存 {lines.length} / {MAX_LINES}</span>
        <span className="console__spacer" />
        <Button variant="ghost" onClick={() => setFollow((value) => !value)}>
          {follow ? "暂停跟随" : "恢复跟随"}
        </Button>
        <Button variant="ghost" onClick={reloadHistory} title="重新读取历史日志">
          <IconRefresh size={14} /> 刷新历史
        </Button>
        <Button variant="ghost" onClick={() => setLiveLines([])} title="仅清空本页视图，不影响服务器日志">
          清空视图
        </Button>
      </div>
      ) : null}

      {!focused && history.status === "loading" && !history.data ? <Spinner label="正在读取日志历史" /> : null}
      {!focused && history.status === "error" ? <ErrorState error={history.error} onRetry={reloadHistory} compact /> : null}
      {focused && located.status === "loading" && !locatedPage ? <Spinner label="正在定位日志" /> : null}
      {focused && located.status === "error" ? <ErrorState error={located.error} onRetry={reloadLocated} compact /> : null}
      {focused && located.status === "success" && locatedPage && !locatedPage.items.some(line => line.seq === logSequence) ? (
        <p className="inline-note" role="status">当前日志缓冲没有第 {logSequence} 行。</p>
      ) : null}

      <div className="console__log" ref={logRef} role="log" aria-label="实例日志" aria-live={focused ? "off" : "polite"}>
        {!focused && lines.length === 0 && history.status !== "loading" ? (
          <EmptyState title="暂无日志" description="后端真实返回空日志。启动实例后，服务端 stdout/stderr 会经日志流展示在这里。" />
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

      <form
        className="console__input"
        onSubmit={(event) => {
          event.preventDefault();
          void sendCommand();
        }}
      >
        <span className="console__prompt" aria-hidden="true">
          <IconTerminal size={14} />
        </span>
        <input
          ref={commandInput}
          value={command}
          onChange={(event) => { setCommand(event.target.value); setCompletion(null); }}
          onKeyDown={handleCommandKey}
          autoComplete="off"
          spellCheck={false}
          role="combobox"
          aria-expanded={Boolean(completion)}
          aria-autocomplete="list"
          aria-controls={completion ? "minecraft-console-completions" : undefined}
          aria-activedescendant={completion ? `minecraft-console-choice-${choice}` : undefined}
          placeholder={
            canConsole
              ? "输入 Minecraft 命令，按 Tab 补全"
              : running
                ? "当前会话无控制台写权限，或后端未开放"
                : "实例未运行：无法发送控制台命令"
          }
          disabled={!canConsole || sending}
          aria-label="控制台命令"
        />
        <Button variant="secondary" type="submit" disabled={!canConsole || sending || command.trim().length === 0}>
          {sending ? "发送中…" : "发送"}
        </Button>
      </form>
      {completion ? <ul id="minecraft-console-completions" className="command-completions" role="listbox" aria-label="命令补全">
        {completion.options.map((option, index) => <li key={option} id={`minecraft-console-choice-${index}`} role="option" aria-selected={index === choice}>
          <Button variant={index === choice ? "secondary" : "ghost"} onClick={() => applyCompletion(option, completion)}>{option}</Button>
        </li>)}
      </ul> : null}
      {sendError ? (
        <p className="inline-note" role="alert">
          {describeApiError(sendError).title}：{describeApiError(sendError).detail}
        </p>
      ) : null}
      <p className="console__hint">
        日志来自后端环缓冲与 SSE；丢弃计数为后端真实值。控制台输入需要运行中实例与 operate 权限，命令会写入审计。
      </p>
    </div>
  );
}
