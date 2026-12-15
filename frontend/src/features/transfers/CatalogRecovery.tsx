import { useEffect, useRef, useState, type ReactNode } from "react";
import type { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import { IconAlert, IconRefresh } from "../../components/icons";
import { Button, ErrorState } from "../../components/primitives";
import { catalogFeedback, type CatalogFeedback } from "./catalogFeedback";
import { labels, messages, cooldown, countdown } from "./sourceLabels";
import "./catalog-recovery.css";

type Props = {
  api: ApiClient;
  error: unknown;
  action: string;
  retry: () => void;
  disabled?: boolean;
  fallbackRetry?: boolean;
  children?: ReactNode;
};

// A failed read can be repeated. Do not accept an install or task submission
// callback here. Unrecognized errors retain their original recovery controls.
export function CatalogRecovery(props: Props) {
  const result = catalogFeedback(props.error);
  if (!result || !(props.error instanceof ApiError)) return <>
    {props.children}
    {props.error != null && <ErrorState compact error={props.error} onRetry={props.fallbackRetry ? props.retry : undefined} />}
  </>;
  return <Recovery key={result.name + result.step} {...props} error={props.error} result={result} />;
}

function Recovery({ api, error, retry, action, disabled, result }: Props & { error: ApiError; result: CatalogFeedback }) {
  const { name, step, probe, hint, wait } = result;
  const [canCheck, setCanCheck] = useState(false);
  const [reading, setReading] = useState(false);
  const [report, setReport] = useState("");
  const [now, setNow] = useState(() => performance.now());
  const [retryAt, setRetryAt] = useState(() => wait > 0 ? now + wait : 0);
  const [checkAt, setCheckAt] = useState(0);
  const active = useRef<AbortController | null>(null);

  useEffect(() => {
    setReading(false);
    setReport("");
    setCheckAt(0);
    setRetryAt(wait > 0 ? performance.now() + wait : 0);
    if (!probe) return;
    const access = new AbortController();
    setCanCheck(false);
    // Only read the local capability bit here. A probe requires an explicit click.
    void api.getTransfers(access.signal).then(data => {
      if (!access.signal.aborted) setCanCheck(data.canCheckSources === true && data.canConfigure === true);
    }).catch(() => {});
    function hide() {
      if (document.hidden) {
        active.current?.abort();
        active.current = null;
        setReading(false);
      } else setNow(performance.now());
    }
    document.addEventListener("visibilitychange", hide);
    return () => {
      access.abort();
      active.current?.abort();
      active.current = null;
      document.removeEventListener("visibilitychange", hide);
    };
  }, [api, probe, error, wait]);

  useEffect(() => {
    if (!retryAt && !checkAt) return;
    let timer: number | undefined;
    function refresh() {
      const clock = performance.now();
      setNow(clock);
      const next = [retryAt, checkAt].filter(time => time > clock);
      if (!next.length) return;
      const remaining = Math.min(...next) - clock;
      const interval = remaining > 60_000 ? remaining % 60_000 || 60_000 : Math.min(1000, remaining);
      timer = window.setTimeout(refresh, Math.ceil(interval));
    }
    refresh();
    return () => window.clearTimeout(timer);
  }, [retryAt, checkAt]);

  async function check() {
    if (!canCheck || !probe || active.current || document.hidden || performance.now() < Math.max(retryAt, checkAt)) return;
    const control = new AbortController();
    active.current = control;
    setReport("");
    setReading(true);
    const timer = window.setTimeout(() => control.abort(), 16_000);
    let next = cooldown;
    try {
      const reply = await api.checkDownloadSource(probe, control.signal);
      if (active.current !== control || control.signal.aborted) return;
      const until = reply.retryAfterMs ?? 0;
      if (until) {
        next = Math.max(cooldown, until);
        setRetryAt(performance.now() + until);
      }
      const [status, advice] = messages[reply.status];
      setReport(reply.status === "ok"
        ? labels[probe][1] + "可读，耗时 " + reply.elapsedMs + " 毫秒。仅检查目录，请重新核对所选内容。"
        : status + "。" + (advice ?? ""));
    } catch (cause) {
      if (active.current !== control) return;
      if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) {
        setCanCheck(false);
        setReport("当前会话无法检查来源。");
      } else {
        setReport(control.signal.aborted ? "本次检查超时。" : cause instanceof ApiError && cause.status === 429
          ? "检查过于频繁，请稍后再试。" : "暂时无法取得检查结果。");
      }
    } finally {
      window.clearTimeout(timer);
      if (active.current === control) {
        active.current = null;
        setNow(performance.now());
        setCheckAt(performance.now() + next);
        setReading(false);
      }
    }
  }

  const waiting = retryAt > now;
  return <section className="catalog-recovery" aria-label={name + " 来源提示"}>
    <div className="catalog-recovery__copy" role="alert">
      <IconAlert size={17} />
      <div>
        <strong>{name} · 未能读取{step}</strong>
        <p>{hint}</p>
      </div>
    </div>
    {waiting && <p>{retryAt - now > 86_400_000 ? "来源要求的等待时间超过一天。" :
      "来源要求等待，" + countdown(retryAt - now) + "后可重试。"}不会自动提交。</p>}
    <div className="catalog-recovery__actions">
      <Button variant="secondary" disabled={disabled || reading || waiting} onClick={retry}>
        <IconRefresh size={14} /> {action}
      </Button>
      {canCheck && <Button variant="ghost" disabled={reading || waiting || checkAt > now} onClick={() => void check()}>
        {reading ? "正在检查目录…" : checkAt > now && !waiting ? countdown(checkAt - now) + "后可重查" : "检查 " + name + " 目录"}
      </Button>}
    </div>
    {report && <p role="status">{report}</p>}
    <details>
      <summary>请求信息</summary>
      <p>方屿接口 HTTP {error.status}{/^[A-Z0-9_]{1,72}$/.test(error.code) && " · " + error.code}</p>
      {error.requestId && /^[a-zA-Z0-9_-]{1,88}$/.test(error.requestId) && <p>请求 ID <code>{error.requestId}</code></p>}
    </details>
  </section>;
}
