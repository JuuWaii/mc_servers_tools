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
  /** 传给 fetch 的额外头（例如 topics 不需要，但可加 Accept）。不在此放 token。 */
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
    this.attempt = 0;
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.abort?.abort();
    this.abort = null;
    this.opts.onStatus?.("closed");
  }

  /** 供「重连后重放」测试/手动触发使用。 */
  setLastEventId(id: string | null): void {
    this.lastEventId = id;
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    this.opts.onStatus?.(this.attempt === 0 ? "connecting" : "reconnecting", { attempt: this.attempt });
    const controller = new AbortController();
    this.abort = controller;
    try {
      const headers: Record<string, string> = {
        Accept: "text/event-stream",
        "Cache-Control": "no-cache",
        ...this.opts.headers,
      };
      if (this.lastEventId) headers["Last-Event-ID"] = this.lastEventId;
      const response = await this.fetchImpl(this.opts.url, {
        method: "GET",
        headers,
        signal: controller.signal,
        cache: "no-store",
      });
      if (!response.ok) throw new Error(`SSE HTTP ${response.status}`);
      if (!response.body) throw new Error("SSE 响应没有可读流");
      this.attempt = 0;
      this.opts.onStatus?.("connected", { attempt: 0 });
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parsed = parseSseBuffer(buffer);
        buffer = parsed.rest;
        for (const message of parsed.messages) this.dispatch(message);
      }
      if (!this.stopped) this.scheduleReconnect("连接已结束");
    } catch (error) {
      if (this.stopped) return;
      this.scheduleReconnect(error instanceof Error ? error.message : String(error));
    }
  }

  private dispatch(message: SseMessage): void {
    if (message.id) this.lastEventId = message.id;
    if (message.event === "stream.reset") {
      let firstSeq: number | null = null;
      try {
        const parsed = JSON.parse(message.data) as { firstSeq?: unknown };
        if (typeof parsed.firstSeq === "number") firstSeq = parsed.firstSeq;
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
      this.opts.onStatus?.("closed", { attempt: this.attempt, error: `重连次数用尽：${reason}` });
      this.stopped = true;
      return;
    }
    const delay = Math.min(this.opts.maxDelayMs, this.opts.baseDelayMs * 2 ** (this.attempt - 1));
    this.opts.onStatus?.("reconnecting", { attempt: this.attempt, error: reason });
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.connect();
    }, delay);
  }
}
