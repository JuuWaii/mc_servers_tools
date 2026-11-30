/**
 * Budget, rate limit, timeout and cancellation for outbound AI calls (R7).
 * Budget is checked BEFORE a request is sent; exhaustion is a hard failure.
 */

export class AiError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'AiError';
    this.code = code;
    this.details = details;
  }
}

export function estimateTokens(chars) {
  return Math.ceil(chars / 4);
}

export function createBudget({ maxChars = Infinity, maxCalls = Infinity, maxTokens = Infinity } = {}) {
  let chars = 0;
  let calls = 0;
  let tokens = 0;
  return {
    /** Reserve capacity for one call; throws before any network work when exceeded. */
    reserve(text) {
      const c = String(text).length;
      const t = estimateTokens(c);
      if (calls + 1 > maxCalls) throw new AiError('BUDGET_EXCEEDED', `调用次数超过预算 ${maxCalls}`, { kind: 'calls' });
      if (chars + c > maxChars) throw new AiError('BUDGET_EXCEEDED', `字符数超过预算 ${maxChars}`, { kind: 'chars' });
      if (tokens + t > maxTokens) throw new AiError('BUDGET_EXCEEDED', `token 估算超过预算 ${maxTokens}`, { kind: 'tokens' });
      chars += c;
      calls += 1;
      tokens += t;
      return { chars: c, tokens: t };
    },
    snapshot() {
      return { chars, calls, tokens };
    },
  };
}

export function createRateLimiter({ intervalMs = 0, maxPerWindow = Infinity, windowMs = 60000 } = {}) {
  let last = 0;
  let windowStart = Date.now();
  let inWindow = 0;
  return {
    async acquire(signal) {
      const now = Date.now();
      if (now - windowStart >= windowMs) {
        windowStart = now;
        inWindow = 0;
      }
      if (inWindow + 1 > maxPerWindow) {
        throw new AiError('RATE_LIMITED', '本地限流：窗口内调用次数已满', { retryAfterMs: windowStart + windowMs - now });
      }
      const wait = last + intervalMs - now;
      if (wait > 0) await sleep(wait, signal);
      last = Date.now();
      inWindow += 1;
    },
  };
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortReason(signal));
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortReason(signal));
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

export function abortReason(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  return new AiError('CANCELLED', '操作已取消');
}

/** Combine caller cancellation with a deadline. Returns {signal, dispose}. */
export function withDeadline(signal, timeoutMs) {
  if (!timeoutMs || !Number.isFinite(timeoutMs)) return { signal, dispose: () => {} };
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  return { signal: combined, dispose: () => {} };
}

/** Throw a structured timeout error when the deadline fired. */
export function assertNotTimedOut(signal, timeoutMs) {
  if (signal?.aborted) {
    if (signal.reason?.name === 'TimeoutError') {
      throw new AiError('TIMEOUT', `外部调用超时（${timeoutMs}ms）`, { timeoutMs });
    }
    throw abortReason(signal);
  }
}
