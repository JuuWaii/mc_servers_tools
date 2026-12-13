import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { pairingAllowed } from "../../api/pairingOrigin";
import { normalizeCode, type Snapshot, type WatchItem, type WatchReply } from "../../api/watch";
import { ConsoleMark, ServerIsland } from "../../components/WorldArt";
import { IconRefresh, IconShield } from "../../components/icons";
import { Button } from "../../components/primitives";
import "./watch.css";

const reasons = {
  invalid: "邀请码无效、已使用或已过期。请向服主获取新码。",
  expired: "查看时间已结束。请向服主获取新码。",
  denied: "查看权限已失效，可能已撤销、到期或服务已重启。",
  unavailable: "未能确认兑换结果。请检查连接，必要时向服主获取新码。",
  limited: "请求过于频繁，请稍后再试。",
  unsafe: "请使用受信任的 HTTPS 或本机回环地址打开看板。",
};
const states = { running: "运行中", stopped: "已停止", starting: "启动中", stopping: "停止中", unknown: "未知" };

const cores = new Map(Object.entries({
  vanilla: "原版", paper: "Paper", purpur: "Purpur", folia: "Folia",
  forge: "Forge", neoforge: "NeoForge", fabric: "Fabric", unknown: "核心未知",
}));

function uptime(seconds: number | null) {
  if (seconds === null) return "—";
  if (seconds < 60) return Math.floor(seconds) + " 秒";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes + " 分";
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours + " 时 " + minutes % 60 + " 分";
  return Math.floor(hours / 24) + " 天 " + hours % 24 + " 时";
}

function Server({ item }: { item: WatchItem }) {
  return <li className="watch-server">
    <div className="watch-identity">
      <ServerIsland id={item.name} />
      <div>
        <h2>{item.name}</h2>
        <p>{cores.get(item.core) ?? item.core} · {item.mcVersion === "unknown" ? "版本未知" : "Minecraft " + item.mcVersion}</p>
      </div>
      <span className="watch-state" data-state={item.state}>{states[item.state]}</span>
    </div>
    <dl>
      <div><dt>在线玩家</dt><dd>{item.playersOnline ?? "—"}{item.playersMax !== null && <small> / {item.playersMax}</small>}</dd></div>
      <div><dt>本次运行</dt><dd>{uptime(item.uptimeSeconds)}</dd></div>
      <div><dt>TPS</dt><dd>{item.tps === null ? "—" : item.tps.toFixed(1)}</dd></div>
    </dl>
  </li>;
}

function Remaining({ until }: { until: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.ceil((until - now) / 1000));
  return <span role="timer">剩余 {Math.floor(seconds / 3600) > 0 && Math.floor(seconds / 3600) + ":"}
    {String(Math.floor(seconds / 60) % 60).padStart(2, "0")}:{String(seconds % 60).padStart(2, "0")}</span>;
}

export function WatchPage() {
  const allowed = pairingAllowed(new URL(location.href)).ok;
  const [code, setCode] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [expires, setExpires] = useState(0);
  const [data, setData] = useState<Snapshot>();
  const [offline, setOffline] = useState(0);
  const [visible, setVisible] = useState(!document.hidden);
  const worker = useRef<Worker | null>(null);
  const deadline = useRef(0);
  const input = useRef<HTMLInputElement>(null);

  function leave(message: string) {
    worker.current?.terminate();
    worker.current = null;
    deadline.current = 0;
    setCode("");
    setData(undefined);
    setOffline(0);
    setBusy(false);
    setExpires(0);
    setNotice(message);
  }

  useLayoutEffect(() => {
    const previous = document.title;
    const root = document.documentElement;
    const previousTheme = root.dataset.theme;
    const previousScheme = root.style.colorScheme;
    const dark = window.matchMedia?.("(prefers-color-scheme: dark)");
    const applyTheme = () => {
      root.dataset.theme = dark?.matches ? "dark" : "light";
      root.style.colorScheme = root.dataset.theme;
    };
    applyTheme();
    dark?.addEventListener("change", applyTheme);
    document.title = "临时看板 · 方屿 BlockIsle";
    function visibility() {
      setVisible(!document.hidden);
      if (!worker.current) return;
      if (deadline.current && Date.now() >= deadline.current) return leave(reasons.expired);
      // Never reveal a hidden page's possibly revoked sample on resume.
      setData(undefined);
      setOffline(0);
      worker.current.postMessage({ kind: document.hidden ? "pause" : "resume" });
    }
    // Clear the rendered sample before a browser can freeze this page in bfcache.
    const hide = () => flushSync(() => leave("已退出看板，请使用新的邀请码。"));
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", hide);
    return () => {
      document.title = previous;
      dark?.removeEventListener("change", applyTheme);
      root.style.colorScheme = previousScheme;
      if (previousTheme) root.dataset.theme = previousTheme;
      else delete root.dataset.theme;
      worker.current?.terminate();
      worker.current = null;
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", hide);
    };
  }, []);

  useEffect(() => {
    if (!expires) return;
    const timeout = setTimeout(() => leave(reasons.expired), Math.max(0, expires - Date.now()));
    return () => clearTimeout(timeout);
  }, [expires]);

  // The form disappears on successful redemption. Put keyboard focus at the
  // board heading, and back at the input after exit or an invalidation.
  const title = useRef<HTMLHeadingElement>(null);
  const active = expires > 0;
  useEffect(() => {
    if (active) title.current?.focus();
    else if (notice) input.current?.focus();
  }, [active, notice]);

  function redeem() {
    if (!allowed || worker.current) return;
    const value = normalizeCode(code);
    if (!value) { setNotice("请输入 16 位邀请码，仅包含数字和字母 A 到 F。"); input.current?.focus(); return; }
    setNotice("");
    setCode("");
    setBusy(true);
    try {
      const channel = new Worker(new URL("./watch.worker.ts", import.meta.url), { type: "module" });
      worker.current = channel;
      channel.onerror = event => {
        event.preventDefault();
        if (worker.current === channel) leave(reasons.unavailable);
      };
      channel.onmessage = ({ data: reply }: MessageEvent<WatchReply>) => {
        if (worker.current !== channel) return;
        if (reply.kind === "ended") return leave(reasons[reply.reason]);
        if (reply.kind === "offline") { setOffline(reply.retrySeconds); return; }
        const until = reply.kind === "started" ? reply.expiresAtMs : reply.snapshot.expiresAtMs;
        if (Date.now() >= until) return leave(reasons.expired);
        deadline.current = until;
        setExpires(until);
        setBusy(false);
        if (reply.kind === "snapshot" && !document.hidden) {
          setData(reply.snapshot);
          setOffline(0);
        }
      };
      channel.postMessage({ kind: "redeem", code: value });
      if (document.hidden) channel.postMessage({ kind: "pause" });
    } catch { leave(reasons.unavailable); }
  }

  const exit = () => leave("已退出看板，重新查看需要新的邀请码。");
  return <main className="watch" aria-labelledby="watch-title">
    <header className="watch-bar">
      <div><ConsoleMark /><strong>方屿 <span>BlockIsle</span></strong></div>
      {expires > 0 && <div>{visible && <Remaining until={expires} />}<Button onClick={exit}>退出看板</Button></div>}
    </header>
    {!expires ? <section className="watch-invite">
      <ServerIsland id="watch" />
      <h1 id="watch-title">临时看板</h1>
      <p>只读查看服主选定的服务器状态、在线人数和运行指标。</p>
      {allowed ? <form onSubmit={event => { event.preventDefault(); redeem(); }}>
        <label htmlFor="watch-code">一次性邀请码</label>
        <input ref={input} id="watch-code" className="field__input" type="password" value={code} disabled={busy}
          autoComplete="one-time-code" spellCheck={false} aria-describedby="watch-help" maxLength={64}
          placeholder="输入或粘贴 16 位邀请码" onChange={event => { setCode(event.target.value); setNotice(""); }} />
        {notice && <p role="status">{notice}</p>}
        {busy ? <Button onClick={exit}>取消兑换</Button> : <Button type="submit" disabled={!code.trim()} variant="primary">进入看板</Button>}
        <p id="watch-help"><IconShield size={14} /> 邀请码 5 分钟内可用一次。刷新或离开页面后需重新获取。</p>
      </form> : <p role="alert">{reasons.unsafe}</p>}
    </section> : <section className="watch-board">
      <div className="watch-heading">
        <div><h1 ref={title} tabIndex={-1} id="watch-title">临时看板</h1>
          <p>{data ? "上次同步 " + new Date(data.sampledAtMs).toLocaleTimeString("zh-CN", { hour12: false }) : "等待首次同步"}
            {offline ? " · 非实时" : " · 自动刷新"}</p></div>
        <Button onClick={() => worker.current?.postMessage({ kind: "refresh" })}><IconRefresh size={15} /> 刷新</Button>
      </div>
      {offline > 0 && <p className="watch-warning" role="alert">暂时无法同步，{offline} 秒后重试。{data && "下方保留上次同步结果。"}</p>}
      {data && visible ? <>
        {data.items.length ? <ul aria-label="服务器状态">{data.items.map((item, index) =>
          <Server key={index} item={item} />)}</ul> : <p>此看板当前没有可查看的服务器。</p>}
        <p className="watch-note">仅供查看 · “—” 表示暂无数据</p>
      </> : !offline && <p role="status">正在读取状态…</p>}
    </section>}
  </main>;
}
