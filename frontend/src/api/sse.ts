// 自研 SSE 客户端（API.md §1/§4）：必须用 fetch + ReadableStream 才能带
// Authorization 头；禁止 EventSource（无法加自定义头，会把 token 放进 URL）。
// 支持：id/event/data 多行、注释/心跳、CRLF、跨 chunk 边界、Last-Event-ID 重连、
// stream.reset（服务端环缓冲被覆盖）回调、指数退避与页面销毁时中止。

export interface SseMessage {
  id: string | null;
  event: string;
  data: string;
}

export interface ParseSseResult {
  messages: SseMessage[];
  rest: string;
}

/** 纯函数解析器（可单测）：只接受已解码文本；返回未消费的尾部。 */
export function parseSseBuffer(buffer: string): ParseSseResult {
  const messages: SseMessage[] = [];
  let rest = buffer.replace(/\r\n/g, "\n");
  let boundary = rest.indexOf("\n\n");
  while (boundary >= 0) {
    const block = rest.slice(0, boundary);
    rest = rest.slice(boundary + 2);
    const message = parseBlock(block);
    if (message) messages.push(message);
    boundary = rest.indexOf("\n\n");
  }
  return { messages, rest };
}

function parseBlock(block: string): SseMessage | null {
  if (!block.trim()) return null;
  let id: string | null = null;
  let event = "message";
  const dataLines: string[] = [];
  for (const rawLine of block.split("\n")) {
    const line = rawLine.startsWith(":") ? "" : rawLine;
    if (!line) continue; // 注释/心跳行
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    switch (field) {
      case "id":
        id = value;
        break;
      case "event":
        event = value || "message";
        break;
      case "data":
        dataLines.push(value);
        break;
      default:
        break;
    }
  }
  if (dataLines.length === 0 && id === null && event === "message") return null;
  return { id, event, data: dataLines.join("\n") };
}

export type SseStatus = "idle" | "connecting" | "connected" | "reconnecting" | "closed";

export interface SseClientOptions {
  url: string;
  /** 传给 fetch 的额外请求头。身份凭据只放在 Authorization 中。 */
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
  onMessage: (message: SseMessage) => void;
  onStatus?: (status: SseStatus, detail?: { attempt: number; error?: string }) => void;
  onStreamReset?: (firstSeq: number | null, raw: string) => void;
  /** 首次退避，默认 1000ms；最大 30s。 */
  baseDelayMs?: number;
  maxDelayMs?: number;
  maxAttempts?: number;
}

export class SseClient {
  private readonly opts: Required<Pick<SseClientOptions, "url" | "onMessage" | "baseDelayMs" | "maxDelayMs" | "maxAttempts">> &
    SseClientOptions;
  private readonly fetchImpl: typeof fetch;
  private abort: AbortController | null = null;
  private stopped = true;
  private lastEventId: string | null = null;
  private epoch: string | null = null;
  private exhausted = false;
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: SseClientOptions) {
    this.opts = {
      baseDelayMs: 1000,
      maxDelayMs: 30000,
      maxAttempts: 12,
      ...options,
      url: options.url,
      onMessage: options.onMessage,
    };
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  get currentLastEventId(): string | null {
    return this.lastEventId;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.exhausted = false;
    this.attempt = 0;
    void this.connect();
  }

  // Cancel just the backoff. A stopped session and a connection already in
  // flight must never start a second reader, even on a rapid double click.
  retryNow(): void {
    if (this.timer === null && !this.exhausted) return;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.stopped = true;
    this.start();
  }

  stop(): void {
    this.stopped = true;
    this.exhausted = false;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.abort?.abort();
    this.abort = null;
    this.opts.onStatus?.("closed");
  }

  setLastEventId(id: string | null): void {
    this.lastEventId = id;
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    const controller = new AbortController();
    this.abort = controller;
    const { signal } = controller;
    const active = () => !this.stopped && !signal.aborted && this.abort === controller;
    this.opts.onStatus?.(this.attempt === 0 ? "connecting" : "reconnecting", { attempt: this.attempt });
    if (!active()) return;
    // Both server streams send a heartbeat every 15 s. Count comments and
    // partial chunks too. One timer per stream, not one per incoming log.
    const timeout = 60_000;
    let lastData = Date.now();
    const checkSilence = () => {
      if (!active()) return;
      const remaining = timeout - Math.max(0, Date.now() - lastData);
      if (remaining > 0) {
        watchdog = setTimeout(checkSilence, remaining);
        return;
      }
      controller.abort();
      this.scheduleReconnect("60 秒未收到后台响应");
    };
    let watchdog = setTimeout(checkSilence, timeout);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    signal.addEventListener("abort", () => {
      clearTimeout(watchdog);
      void reader?.cancel().catch(() => {});
    }, { once: true });
    try {
      const headers: Record<string, string> = {
        Accept: "text/event-stream",
        "Cache-Control": "no-cache",
        ...this.opts.headers,
      };
      if (this.lastEventId) headers["Last-Event-ID"] = this.lastEventId;
      if (this.epoch) headers["X-BlockIsle-Event-Epoch"] = this.epoch;
      const response = await this.fetchImpl(this.opts.url, { method: "GET", headers, signal, cache: "no-store" });
      const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
      if (!active() || !response.ok || (type && type !== "text/event-stream")) {
        void response.body?.cancel().catch(() => {});
        if (!active()) return;
        this.scheduleReconnect(!response.ok ? `实时连接失败（HTTP ${response.status}）` : "后台没有返回实时数据流");
        return;
      }
      if (!response.body) {
        this.scheduleReconnect("后台没有返回实时数据");
        return;
      }
      // A new daemon may already be past the old sequence. Keep the old
      // epoch paired with its cursor until the first new ID (including 0).
      const epoch = response.headers.get("X-BlockIsle-Event-Epoch");
      const nextEpoch = epoch && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(epoch) ? epoch : null;
      this.epoch ??= nextEpoch;
      reader = response.body.getReader();
      this.opts.onStatus?.("connected", { attempt: 0 });
      const decoder = new TextDecoder();
      let buffer = "";
      while (active()) {
        const { done, value } = await reader.read();
        if (!active()) return;
        if (done) break;
        if (value.length === 0) continue;
        lastData = Date.now();
        this.attempt = 0;
        buffer += decoder.decode(value, { stream: true });
        const parsed = parseSseBuffer(buffer);
        buffer = parsed.rest;
        for (const message of parsed.messages) {
          if (!active()) return;
          if (message.id !== null) this.epoch = nextEpoch;
          this.dispatch(message);
        }
      }
      if (active()) this.scheduleReconnect("连接已结束");
    } catch {
      if (active()) this.scheduleReconnect(reader ? "与后台的连接已中断" : "暂时无法连接后台");
    } finally {
      clearTimeout(watchdog);
      if (this.abort === controller) this.abort = null;
      controller.abort();
    }
  }

  private dispatch(message: SseMessage): void {
    if (message.id !== null) this.lastEventId = message.id || null;
    if (message.event === "stream.reset") {
      let firstSeq: number | null = null;
      try {
        const body = JSON.parse(message.data);
        const seq = body?.data?.firstSeq ?? body?.firstSeq;
        if (Number.isSafeInteger(seq) && seq >= 0) firstSeq = seq;
      } catch {
        firstSeq = null;
      }
      this.opts.onStreamReset?.(firstSeq, message.data);
    }
    this.opts.onMessage(message);
  }

  private scheduleReconnect(reason: string): void {
    if (this.stopped) return;
    this.attempt += 1;
    if (this.attempt > this.opts.maxAttempts) {
      this.stopped = true;
      this.exhausted = true;
      this.opts.onStatus?.("closed", { attempt: this.attempt, error: `自动重连已停止，${reason}` });
      return;
    }
    const delay = Math.min(this.opts.maxDelayMs, this.opts.baseDelayMs * 2 ** (this.attempt - 1));
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.connect();
    }, delay);
    this.opts.onStatus?.("reconnecting", { attempt: this.attempt, error: reason });
  }
}
