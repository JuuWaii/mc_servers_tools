import { useCallback, useEffect, useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import { sourceIds, type DownloadSource, type SourceResult, type SourceStatus } from "../../api/source-checks";
import { Dialog } from "../../components/dialog";
import { IconAlert, IconCheck, IconClock } from "../../components/icons";
import { Button } from "../../components/primitives";
import "./source-checks.css";

const labels: Record<DownloadSource, [string, string]> = {
  mojang: ["Mojang", "原版游戏版本"],
  paper: ["PaperMC", "Paper 版本目录"],
  fabric: ["Fabric", "支持的游戏版本"],
  forge: ["Forge", "推荐与最新构建"],
  neoforge: ["NeoForge", "Maven 版本目录"],
  modrinth: ["Modrinth", "资源市场搜索"],
  adoptium: ["Adoptium", "Temurin 21 版本"],
};

type Status = SourceStatus | "busy" | "unknown";
const messages: Record<Status, [string, string?]> = {
  ok: ["正常"],
  timeout: ["超时", "目录响应较慢，稍后单独重试。"],
  network: ["连接失败", "检查本机网络、DNS 和代理设置。"],
  tls: ["证书异常", "核对系统时间和网络代理，保留证书验证。"],
  "rate-limited": ["来源限流", "暂停请求，等待来源允许重试。"],
  unavailable: ["服务不可用", "来源暂未提供目录，稍后重试。"],
  invalid: ["响应异常", "目录内容无法识别，检查网络登录页或应用更新。"],
  busy: ["请稍候", "本机有检查在进行或刚结束。"],
  unknown: ["未取得结果", "检查与本机后台的连接后重试。"],
};

type Reading = { status: Status; until: number; result?: SourceResult };
type Readings = Partial<Record<DownloadSource, Reading>>;
const cooldown = 15_000;

function countdown(ms: number) {
  if (ms <= 60_000) return Math.ceil(ms / 1000) + " 秒";
  if (ms <= 3_600_000) return Math.ceil(ms / 60_000) + " 分钟";
  return ms <= 86_400_000 ? Math.ceil(ms / 3_600_000) + " 小时" : "稍后";
}

function displayTime(ms: number) {
  return new Date(ms).toLocaleTimeString("zh-CN", { hour12: false });
}

function SourceLine({ source, reading, index, now, disabled, check }: {
  source: DownloadSource; reading?: Reading; index: number; now: number; disabled: boolean; check: () => void;
}) {
  const [name, usage] = labels[source];
  const pending = index >= 0;
  const wait = (reading?.until ?? 0) - now;
  const [status, hint] = reading ? messages[reading.status] : ["未检查"];
  const result = reading?.result;
  const ok = reading?.status === "ok";
  const tone = pending ? "active" : !reading ? "empty" : ok ? "good" : "warning";
  return <li className="source-line">
    <div className="source-line__name"><strong>{name}</strong><small>{usage}</small></div>
    <div className="source-line__result" data-tone={tone}>
      <span>{pending ? <><IconClock />{index < 2 ? "检查中" : "等待中"}</>
        : <>{reading && (ok ? <IconCheck /> : <IconAlert />)}{status}</>}</span>
      {!pending && result && <small>{result.elapsedMs} ms · {displayTime(result.checkedAtMs)}</small>}
    </div>
    <button type="button" className="btn btn--secondary" aria-label={"检查 " + name} onClick={check}
      disabled={disabled || wait > 0}>{pending ? "检查" : wait > 0 ? countdown(wait) : ok ? "重查" : reading ? "重试" : "检查"}</button>
    {!pending && hint && <p className="source-line__hint">{hint}</p>}
  </li>;
}

export function SourceChecks({ client }: { client: ApiClient }) {
  const [open, setOpen] = useState(false);
  const [readings, setReadings] = useState<Readings>({});
  const [pending, setPending] = useState<DownloadSource[]>([]);
  const [locked, setLocked] = useState(false);
  const [now, setNow] = useState(0);
  const active = useRef<AbortController | null>(null);

  const cancel = useCallback(() => {
    active.current?.abort();
    active.current = null;
    setPending([]);
  }, []);

  useEffect(() => {
    if (!open) return;
    function onVisibility() {
      if (document.hidden) cancel();
      else setNow(performance.now());
    }
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      active.current?.abort();
      active.current = null;
    };
  }, [open, cancel]);

  const cooling = sourceIds.some(source => (readings[source]?.until ?? 0) > now);
  useEffect(() => {
    if (!open || !cooling) return;
    const timer = window.setInterval(() => setNow(performance.now()), 1000);
    return () => window.clearInterval(timer);
  }, [open, cooling]);

  function check(sources: readonly DownloadSource[]) {
    if (active.current || document.hidden || !open || locked) return;
    const start = performance.now();
    const queue = sources.filter(source => (readings[source]?.until ?? 0) <= start);
    if (!queue.length) return;
    const batch = new AbortController();
    active.current = batch;
    setPending(queue.slice());

    async function worker() {
      while (!batch.signal.aborted && !document.hidden) {
        const source = queue.shift();
        if (!source) break;
        const controller = new AbortController();
        const abort = () => controller.abort();
        const timer = window.setTimeout(abort, 16_000);
        batch.signal.addEventListener("abort", abort, { once: true });
        let reading: Reading;
        try {
          const result = await client.checkDownloadSource(source, controller.signal);
          reading = { status: result.status, result, until: performance.now() + Math.max(cooldown, result.retryAfterMs ?? 0) };
        } catch (error) {
          if (batch.signal.aborted) return;
          if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
            cancel();
            setReadings({});
            setLocked(true);
            return;
          }
          const busy = error instanceof ApiError && error.status === 429;
          reading = { status: busy ? "busy" : "unknown", until: performance.now() + cooldown };
        } finally {
          clearTimeout(timer);
          batch.signal.removeEventListener("abort", abort);
        }
        if (batch.signal.aborted) return;
        setNow(performance.now());
        setReadings(previous => ({ ...previous, [source]: reading }));
        setPending(previous => previous.filter(item => item !== source));
      }
    }

    void Promise.all([worker(), worker()]).then(() => {
      if (active.current === batch) cancel();
    });
  }

  function close() {
    cancel();
    setOpen(false);
  }

  const busy = pending.length > 0;
  const failed = sourceIds.filter(id => readings[id] && readings[id]?.status !== "ok");
  const ready = (id: DownloadSource) => (readings[id]?.until ?? 0) <= now;
  const count = sourceIds.filter(id => readings[id] && !pending.includes(id)).length;
  const passed = sourceIds.filter(id => readings[id]?.status === "ok" && !pending.includes(id)).length;
  const available = sourceIds.filter(ready).length;

  if (locked && !open) return null;
  return <div className="source-checks">
    <Button onClick={() => { setNow(performance.now()); setOpen(true); }}>检查下载源</Button>
    <Dialog open={open} title="检查下载源" onClose={close} footer={<>
      <Button variant="ghost" onClick={close}>关闭</Button>
      {!locked && (busy ? <Button onClick={cancel}>停止检查</Button> : <>
        {failed.length > 0 && <Button disabled={!failed.some(ready)} onClick={() => check(failed)}>重试异常项</Button>}
        <Button variant="primary" disabled={!available}
          onClick={() => check(sourceIds)}>{available === sourceIds.length ? "全部检查" : available ? "检查其余可用项" : "稍后重查"}</Button>
      </>)}
    </>}>
      {locked ? <p role="alert">本机检查权限或后台版本已变化，请关闭后刷新下载中心。</p> : <>
        <p className="source-checks__intro">按需读取官方目录，不下载软件包。耗时只反映目录响应，无法预测文件下载速度。</p>
        <div role="status" className="source-checks__summary">
          <strong>{busy ? "剩余 " + pending.length + " 项" : count ? passed + " 项正常 · 已检查 " + count + " 项" : sourceIds.length + " 个内置来源"}</strong>
          <span>{busy ? "同时最多 2 项" : cooling ? "倒计时结束后可重查" : "结果仅在本页保留"}</span>
        </div>
        <ul className="source-checks__list">
          {sourceIds.map(source => <SourceLine key={source} source={source} now={now} index={pending.indexOf(source)}
            reading={readings[source]} disabled={busy} check={() => check([source])} />)}
        </ul>
      </>}
    </Dialog>
  </div>;
}
