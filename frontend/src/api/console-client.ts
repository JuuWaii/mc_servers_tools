// Same transport and authentication for the home screen and feature pages.
// Keep the first view independent of the full catalog of management endpoints.
import { apiErrorFromResponse, NetworkError } from "./errors";
import type { CreateInstanceInput, HealthResponse, InstanceListResponse, InstanceMetrics, InstanceResponse, MemoryPreview, Meta, PairSession } from "./types";

export interface ApiClientOptions {
  /** 默认相对路径（同源 /api/v1）；联调时由 Vite 代理转发到本机后端。 */
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  /** GET 失败重试次数（不含首次）。 */
  retries?: number;
  /** 便于测试注入延迟。 */
  retryDelayMs?: number;
  /**
   * 本机会话令牌提供者（仅在内存中，绝不写 localStorage/sessionStorage/URL/日志）。
   * 桌面壳走 WKUserScript 注入、联调走 Vite 代理时不需要；独立浏览器访问 /app 时
   * 由用户在「会话令牌」页输入后以 Authorization 头随请求发送。
   */
  tokenProvider?: () => string | null;
}

const JSON_HEADERS = { "Content-Type": "application/json", Accept: "application/json" };

export class ConsoleClient {
  protected readonly baseUrl: string;
  protected readonly fetchImpl: typeof fetch;
  private readonly retries: number;
  private readonly retryDelayMs: number;
  private readonly tokenProvider: () => string | null;

  constructor(options: ApiClientOptions = {}) {
    this.baseUrl = options.baseUrl ?? "/api/v1";
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.retries = options.retries ?? 1;
    this.retryDelayMs = options.retryDelayMs ?? 250;
    this.tokenProvider = options.tokenProvider ?? (() => null);
  }

  /** 不打印 token；只判断是否已提供。 */
  get hasToken(): boolean {
    return Boolean(this.tokenProvider());
  }

  protected authHeadersInternal(): Record<string, string> {
    const token = this.tokenProvider();
    if (!token) return {};
    return { Authorization: `Bearer ${token}` };
  }

  protected async request<T>(path: string, init: RequestInit = {}, retryable = false): Promise<T> {
    let lastError: unknown = null;
    const attempts = retryable ? this.retries + 1 : 1;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (init.signal?.aborted) throw init.signal.reason;
      try {
        const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
          ...init,
          headers: { ...JSON_HEADERS, ...this.authHeadersInternal(), ...(init.headers ?? {}) },
        });
        if (!response.ok) throw await apiErrorFromResponse(response);
        if (response.status === 204) return undefined as T;
        return (await response.json()) as T;
      } catch (error) {
        if (init.signal?.aborted) throw error;
        lastError = error;
        const retriable = retryable && !(error instanceof Response);
        // 网络错误/5xx 才重试；4xx 业务错误重试没有意义。
        const status = extractStatus(error);
        const shouldRetry = retriable && (status === null || status >= 500);
        if (!shouldRetry || attempt === attempts - 1) break;
        await delay(this.retryDelayMs * (attempt + 1));
      }
    }
    if (lastError instanceof TypeError) {
      throw new NetworkError(`请求 ${path} 时网络失败`, lastError);
    }
    throw lastError;
  }

  /**
   * R6 一次性配对码兑换。**故意不带 Authorization**，也不修改本 client 的 token；
   * 调用方 success 后才把 session.token 交给现有 TokenGate/App 内存。
   */
  async pairSession(code: string, clientName: string): Promise<PairSession> {
    // Security: fixed relative exact path (same-origin); no redirects (307 must not
    // forward the one-time code), no credentials/cookies, no cache, browser same-origin mode.
    const response = await this.fetchImpl("/api/v1/auth/pair", {
      method: "POST",
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      mode: "same-origin",
      headers: JSON_HEADERS,
      body: JSON.stringify({ code, clientName }),
    });
    if (!response.ok) throw await apiErrorFromResponse(response);
    const data = (await response.json()) as { session?: PairSession };
    if (!data?.session || typeof data.session.token !== "string") throw new NetworkError("配对响应缺少会话令牌");
    return data.session;
  }

  /** 公开健康检查：用于确认「连的是不是本项目的后端」（runtime 约定 /health.app）。 */
  async getHealth(): Promise<HealthResponse> {
    const response = await this.fetchImpl("/health", { method: "GET", headers: { Accept: "application/json" } });
    if (!response.ok) throw await apiErrorFromResponse(response);
    return (await response.json()) as HealthResponse;
  }

  getMeta(): Promise<Meta> {
    return this.request<Meta>("/meta", { method: "GET" }, true);
  }

  listInstances(params: { limit?: number; state?: string; cursor?: string } = {}, signal?: AbortSignal): Promise<InstanceListResponse> {
    const search = new URLSearchParams();
    if (params.limit !== undefined) search.set("limit", String(params.limit));
    if (params.state) search.set("state", params.state);
    if (params.cursor) search.set("cursor", params.cursor);
    const qs = search.toString();
    return this.request<InstanceListResponse>(`/instances${qs ? `?${qs}` : ""}`, { method: "GET", signal }, true);
  }

  previewMemory(instanceIds: string[], signal: AbortSignal): Promise<MemoryPreview> {
    return this.request("/memory/preview", {
      method: "POST", signal, body: JSON.stringify({ instanceIds }),
    });
  }

  getInstanceMetrics(instanceId: string, signal?: AbortSignal): Promise<{ metrics: InstanceMetrics }> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/metrics`, { method: "GET", signal }, true);
  }

  createInstance(input: CreateInstanceInput): Promise<InstanceResponse> {
    return this.request<InstanceResponse>("/instances", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }
}

function extractStatus(error: unknown): number | null {
  const status = (error as { status?: unknown })?.status;
  return typeof status === "number" ? status : null;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
