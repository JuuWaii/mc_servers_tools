// 统一错误模型：UI 按 code 分支，message 只作中文可读补充（API.md §2）。
// 前端不解析 message 做逻辑，也不把服务端英文文本直接当唯一提示。

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly requestId: string | null;
  readonly details: Record<string, unknown> | null;
  /** 429 时的建议等待毫秒数（Retry-After 头或保守默认）。 */
  readonly retryAfterMs: number | null;

  constructor(opts: {
    code: string;
    message: string;
    status: number;
    requestId?: string | null;
    details?: Record<string, unknown> | null;
    retryAfterMs?: number | null;
  }) {
    super(opts.message);
    this.name = "ApiError";
    this.code = opts.code;
    this.status = opts.status;
    this.requestId = opts.requestId ?? null;
    this.details = opts.details ?? null;
    this.retryAfterMs = opts.retryAfterMs ?? null;
  }
}

/** 网络层失败（未拿到 HTTP 响应）：与后端业务错误分开显示。 */
export class NetworkError extends Error {
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = "NetworkError";
  }
}

/** 各 code 的用户可读补充（服务端 message 已中文，这里用于更明确的操作建议）。 */
const CODE_HINTS: Record<string, string> = {
  UNAUTHORIZED: "需要会话令牌：请通过桌面壳或本机联调代理访问；令牌不会存放在页面里。",
  FORBIDDEN: "当前会话权限不足。可以查看的内容不受影响，但不能执行该操作。",
  NOT_FOUND: "目标资源不存在或已被删除。",
  CONFLICT: "数据已发生变化，请刷新后重试。",
  PRECONDITION_FAILED: "你看到的版本已过期（例如配置被其他会话修改），请查看差异后重试。",
  RATE_LIMITED: "请求过于频繁，请稍后再试。",
  NOT_IMPLEMENTED: "后端当前版本未实现该能力（以 meta.capabilities 为准）。",
  HOST_REJECTED: "后端拒绝了当前 Host。请通过本机 loopback 或桌面壳访问。",
  ORIGIN_REJECTED: "后端拒绝了当前 Origin（跨源保护）。请使用同源托管或本机联调代理。",
  INSTANCE_MEMORY_INSUFFICIENT: "在实例概览中查看当前内存预算与建议。",
  INSTANCE_PORT_CONFLICT: "端口已被占用，请改用其它端口。",
  INSTANCE_CORE_UNSUPPORTED: "暂不支持该核心类型。",
  JAVA_RUNTIME_IN_USE: "该 Java 运行时仍被实例引用或正在运行，不能删除。",
  EULA_REQUIRED: "启动前需要你明确同意 Minecraft EULA（不会代签）。",
  OPERATION_NOT_CANCELLABLE: "该任务当前阶段不可取消。",
  PAYLOAD_TOO_LARGE: "请求内容过大。",
  METHOD_NOT_ALLOWED: "该接口不支持此请求方法。",
  INTERNAL: "后端内部错误，请把 requestId 提供给支持排查。",
};

export function describeApiError(error: unknown): {
  title: string;
  detail: string;
  code: string | null;
  requestId: string | null;
  hint: string | null;
} {
  if (error instanceof ApiError) {
    return {
      title: error.message || "请求失败",
      detail: `错误码：${error.code}`,
      code: error.code,
      requestId: error.requestId,
      hint: CODE_HINTS[error.code] ?? null,
    };
  }
  if (error instanceof NetworkError) {
    return {
      title: "无法连接后端",
      detail: error.message,
      code: null,
      requestId: null,
      hint: "后端可能未启动、端口不正确或连接被拒绝；界面不会伪造数据。",
    };
  }
  return {
    title: "发生未知错误",
    detail: error instanceof Error ? error.message : String(error),
    code: null,
    requestId: null,
    hint: null,
  };
}

/** 从 HTTP 响应构造错误对象；响应体不符合错误模型时也要能显示。 */
export async function apiErrorFromResponse(response: Response): Promise<ApiError> {
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  const err = (body as { error?: { code?: string; message?: string; details?: Record<string, unknown> | null; requestId?: string } } | null)?.error;
  if (err && typeof err.code === "string") {
    return new ApiError({
      code: err.code,
      message: typeof err.message === "string" ? err.message : "请求失败",
      status: response.status,
      requestId: typeof err.requestId === "string" ? err.requestId : null,
      details: err.details ?? null,
      retryAfterMs: parseRetryAfter(response.headers.get("retry-after"), response.status),
    });
  }
  return new ApiError({
    code: `HTTP_${response.status}`,
    message: `请求失败（HTTP ${response.status}）`,
    status: response.status,
    requestId: response.headers.get("x-request-id"),
    retryAfterMs: parseRetryAfter(response.headers.get("retry-after"), response.status),
  });
}

/**
 * 429 退避时间：优先用服务端 Retry-After；缺失时用保守默认（后端认证失败窗口 60s）。
 * 前端不做自动重试，只把等待时间告诉用户，避免共享 IP 的有效令牌被无效请求拖累。
 */
function parseRetryAfter(header: string | null, status: number): number | null {
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1000));
    const date = Date.parse(header);
    if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  }
  if (status === 429) return 60_000;
  return null;
}

export function isUnauthorized(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.status === 401 || error.status === 403 || error.code === "UNAUTHORIZED" || error.code === "FORBIDDEN")
  );
}

export function isRateLimited(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 429 || error.code === "AUTH_RATE_LIMITED");
}
