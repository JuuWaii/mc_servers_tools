// 独立浏览器访问 /app 时的登录页：
//  - 一次性配对码模式（R6）：仅同源 HTTPS 或字面 loopback HTTP；显式提交、不自动重试、成功后交给现有 gate；
//  - 会话令牌手输兼容模式。
// 配对码/token 只在本页 React 内存短暂存在：不写 localStorage/sessionStorage、不进 URL/日志、不渲染成功后的 token。
import { useEffect, useRef, useState } from "react";
import { ApiError, describeApiError } from "../../api/errors";
import type { PairSession } from "../../api/types";
import { Banner, Button } from "../../components/primitives";
import { IconCube, IconShield } from "../../components/icons";

export type PairLocation = { protocol: string; hostname: string; username?: string; password?: string };

/** 配对码模式只允许同源 HTTPS，或字面 loopback HTTP；拒绝 userinfo。 */
export function pairingAllowed(loc: PairLocation): { ok: boolean; reason: string } {
  if (loc.username || loc.password) return { ok: false, reason: "URL 含 userinfo，拒绝配对" };
  if (loc.protocol === "https:") return { ok: true, reason: "" };
  const loopback = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
  if (loc.protocol === "http:" && loopback.has(loc.hostname)) return { ok: true, reason: "" };
  return { ok: false, reason: "配对码仅允许同源 HTTPS 或本机 loopback HTTP" };
}

function safePairError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 501) return "当前后端未启用远程配对（501）。请改用会话令牌，或让本机管理员启用远程配对。";
    if (error.status === 401) return "配对码无效、已过期或已被使用。请向管理员获取新配对码；本页不会自动重试。";
    if (error.status === 403) return "当前来源/权限不允许配对。仅允许同源 HTTPS 或本机 loopback 的显式允许来源。";
    if (error.status === 429) return "尝试过于频繁，请稍后再获取新配对码；本页不会自动重试。";
    if (error.status === 409) return "配对码当前不可用；请获取新配对码，不要重复提交。";
    return `配对失败（${error.status || "网络"}）；请检查来源/网络后重新获取配对码，不自动重试。`;
  }
  return "配对请求失败；请检查网络/来源后重新获取配对码，不自动重试。";
}

export function TokenGate({
  error,
  onSubmit,
  onCancel,
  pairSession,
}: {
  error: unknown;
  onSubmit: (token: string) => void;
  /** 仅在已有可用会话、用户主动想更换令牌时可取消返回。 */
  onCancel?: () => void;
  /** R6 配对兑换；成功后只把 session.token 交给现有 gate，不在本组件保存。 */
  pairSession?: (code: string, clientName: string) => Promise<PairSession>;
}) {
  const allowed = pairingAllowed(typeof window !== "undefined" ? window.location : { protocol: "http:", hostname: "" });
  const pairAvailable = allowed.ok && typeof pairSession === "function";
  const [mode, setMode] = useState<"pair" | "token">(pairAvailable ? "pair" : "token");
  const [value, setValue] = useState("");
  const [code, setCode] = useState("");
  const [pairing, setPairing] = useState(false);
  const pairingRef = useRef(false);
  const [pairError, setPairError] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const info = error ? describeApiError(error) : null;
  const rateLimited = error instanceof ApiError && (error.status === 429 || error.code === "AUTH_RATE_LIMITED");
  const retryAfterMs = error instanceof ApiError ? error.retryAfterMs : null;
  const [remainingMs, setRemainingMs] = useState(rateLimited ? (retryAfterMs ?? 60_000) : 0);

  useEffect(() => {
    if (!rateLimited) return;
    setRemainingMs(retryAfterMs ?? 60_000);
    const timer = setInterval(() => {
      setRemainingMs((current) => Math.max(0, current - 1000));
    }, 1000);
    return () => clearInterval(timer);
  }, [rateLimited, retryAfterMs]);

  const waitSeconds = Math.ceil(remainingMs / 1000);
  const disabled = rateLimited && remainingMs > 0;

  function submitToken() {
    const token = value.trim();
    if (token.length < 16) {
      setLocalError("令牌长度过短。本机会话令牌由后端生成（通常 ≥64 字符）。");
      return;
    }
    setLocalError(null);
    onSubmit(token);
  }

  async function submitPair() {
    // Ref latch closes the setState-not-yet-rendered double-click window.
    if (!pairAvailable || pairingRef.current || pairing || disabled) return;
    const input = code.trim();
    if (!input) {
      setPairError("请输入管理员生成的一次性配对码。");
      return;
    }
    if (input.length > 256) {
      setPairError("配对码过长；请确认内容没有粘贴错误。");
      return;
    }
    setPairError(null);
    pairingRef.current = true;
    setPairing(true);
    setCode(""); // 立即清空一次性表单，避免在等待/失败时重放或误重试
    try {
      const session = await pairSession(input, "MC-001 Web（本机浏览器）");
      onSubmit(session.token);
    } catch (caught) {
      setPairError(safePairError(caught));
    } finally {
      pairingRef.current = false;
      setPairing(false);
    }
  }

  const title = mode === "pair" ? "使用一次性配对码登录" : "需要本机会话令牌";

  return (
    <div className="token-gate">
      <div className="token-gate__card">
        <div className="token-gate__brand">
          <span className="brand-mark" aria-hidden="true">
            <IconCube size={18} />
          </span>
          <span>MC-001 控制台</span>
        </div>
        <h1 className="token-gate__title">{title}</h1>
        {pairAvailable ? (
          <div className="token-gate__actions" role="tablist" aria-label="登录方式">
            <Button variant={mode === "pair" ? "primary" : "ghost"} onClick={() => { if (!pairing) { setMode("pair"); setPairError(null); } }} disabled={pairing} aria-selected={mode === "pair"}>
              配对码
            </Button>
            <Button variant={mode === "token" ? "primary" : "ghost"} onClick={() => { if (!pairing) { setMode("token"); setLocalError(null); } }} disabled={pairing} aria-selected={mode === "token"}>
              会话令牌
            </Button>
          </div>
        ) : null}

        {mode === "pair" && pairAvailable ? (
          <>
            <p className="token-gate__description">
              配对码由本机管理员生成，一次性有效；仅允许同源 HTTPS 或本机 loopback HTTP。
              兑换成功后进入现有会话；本页不会展示、保存或转发配对码/会话令牌。
            </p>
            {rateLimited ? (
              <Banner tone="warning" role="alert">
                认证失败次数过多（AUTH_RATE_LIMITED）。本页不会自动重试；
                {waitSeconds > 0 ? `请等待约 ${waitSeconds} 秒后再试。` : "现在可以重试。"}
              </Banner>
            ) : info ? (
              <Banner tone="warning">{info.title}{info.code ? `（${info.code}）` : ""}</Banner>
            ) : null}
            <label className="field">
              <span className="field__label">一次性配对码</span>
              <input
                className="field__input"
                type="password"
                autoComplete="one-time-code"
                spellCheck={false}
                value={code}
                onChange={(event) => setCode(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !pairing && !disabled) void submitPair();
                }}
                placeholder="输入管理员生成的配对码"
                aria-describedby="pair-help"
                disabled={pairing}
              />
            </label>
            {pairError ? <p className="form-error" role="alert">{pairError}</p> : null}
            <div className="token-gate__actions">
              {onCancel ? <Button variant="secondary" onClick={onCancel} disabled={pairing}>取消</Button> : null}
              <Button variant="primary" onClick={() => void submitPair()} disabled={pairing || disabled || code.trim().length === 0}>
                {pairing ? "兑换中…" : "使用配对码登录"}
              </Button>
            </div>
            <p className="token-gate__note" id="pair-help">
              <IconShield size={12} /> 配对码只在此表单短暂使用，提交后立即清空；失败不会自动重试或重放；不写入 localStorage/URL。
            </p>
            <p className="token-gate__note">也可切换到“会话令牌”手动输入（兼容）。</p>
          </>
        ) : (
          <>
            <p className="token-gate__description">
              后端只接受带 Bearer 的 API 请求。令牌由本机守护进程生成，保存在数据目录的
              <code>runtime/session-token</code>（0600）。令牌只会保存在本页内存中，刷新后需要重新输入；桌面壳会自动注入，无需此步骤。
            </p>
            {!allowed.ok ? <Banner tone="warning">{allowed.reason}；当前仅可使用会话令牌。</Banner> : null}
            {rateLimited ? (
              <Banner tone="warning" role="alert">
                认证失败次数过多（AUTH_RATE_LIMITED）。为避免共享 IP 被无效请求继续锁住，本页不会自动重试；
                {waitSeconds > 0 ? `请等待约 ${waitSeconds} 秒后再使用正确令牌。` : "现在可以重试。"}
              </Banner>
            ) : info ? (
              <Banner tone="warning">{info.title}{info.code ? `（${info.code}）` : ""}</Banner>
            ) : null}
            <label className="field">
              <span className="field__label">会话令牌</span>
              <input
                className="field__input"
                type="password"
                autoComplete="off"
                spellCheck={false}
                value={value}
                onChange={(event) => setValue(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !disabled) submitToken();
                }}
                placeholder="粘贴 runtime/session-token 文件内容"
                aria-describedby="token-help"
              />
            </label>
            {localError ? <p className="form-error" role="alert">{localError}</p> : null}
            <div className="token-gate__actions">
              {onCancel ? <Button variant="secondary" onClick={onCancel}>取消</Button> : null}
              <Button variant="primary" onClick={submitToken} disabled={value.trim().length === 0 || disabled}>
                {disabled ? `请等待 ${waitSeconds}s` : "使用此令牌"}
              </Button>
            </div>
            <p className="token-gate__note" id="token-help">
              <IconShield size={12} /> 令牌不会出现在 URL、日志、localStorage 或构建产物中；只在本页内存与服务端之间传输。
            </p>
          </>
        )}
      </div>
    </div>
  );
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
