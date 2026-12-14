import { useEffect, useState } from "react";
import type { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import type { InstanceDetail, JoinStatus } from "../../api/types";
import { Dialog } from "../../components/dialog";
import { IconCheck, IconMonitor } from "../../components/icons";
import { Button, Spinner } from "../../components/primitives";
import { InviteCard } from "./InviteCard";
import { gameEdition } from "./gameInvite";
import "./join.css";

type Props = { api: ApiClient; instance: InstanceDetail; close: () => void; logs?: () => void };
const reasons = {
  starting: ["服务器仍在启动", "等待日志显示准备完成，再重新检查。"],
  stopping: ["服务器正在停止", "等保存和退出完成，再从概览重新启动。"],
  stopped: ["服务器已停止", "请刷新概览，启动后再检查。"],
  unowned: ["无法确认游戏端口归属", "请核对启动日志与端口配置。方屿只检查自己启动并确认归属的游戏进程。"],
  disabled: ["已监听，状态查询已关闭", "当前设置关闭了 enable-status。仍可尝试直接连接。如需显示游戏状态，请停服后在服务器属性中开启。"],
  unresponsive: ["游戏端口暂未返回状态", "请稍后重试，或查看启动日志。服务器可能还在加载世界或关闭了状态查询。"],
  "version-mismatch": ["游戏版本与配置不一致", "请核对正在运行的核心与游戏版本，再给玩家发送客户端包。"],
  ready: ["游戏已响应", "在这台 Mac 上打开 Minecraft Java 版，选择「多人游戏 → 直接连接」。"],
} as const;

function failure(error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 429) return "检查过于频繁，请稍后重试。";
    if (error.status === 409) return "实例已发生变化，请刷新概览后再试。";
    if (error.status === 403 || error.status === 401) return "请使用本机管理员会话重新进入。";
  }
  return "未能完成检查，请确认管理器连接后重试。";
}

function count(value: unknown) {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function valid(sample: JoinStatus, version: string, port: number) {
  if (!sample || !Object.hasOwn(reasons, sample.status) || sample.port !== port ||
      !Number.isInteger(port) || port < 1 || port > 65535 || !count(sample.sampledAtMs) ||
      sample.sampledAtMs > 8.64e15 || (sample.gameVersion !== null && sample.gameVersion !== version) ||
      (sample.reportedVersion !== null && !/^\d{1,2}\.\d{1,2}(?:\.\d{1,2})?$/.test(sample.reportedVersion))) return false;
  if (["disabled", "ready", "version-mismatch", "unresponsive"].includes(sample.status) && sample.listenerOwned !== true) return false;
  if (["ready", "version-mismatch"].includes(sample.status)) {
    return (count(sample.online) && count(sample.max)) || (!!sample.reportedVersion && count(sample.protocol) && !!sample.protocol);
  }
  return true;
}

function Summary({ sample, fresh }: { sample: JoinStatus; fresh: boolean }) {
  const ok = sample.status === "ready";
  const [title, hint] = reasons[sample.status];
  const conflicts = ok && sample.reportedVersion && sample.gameVersion && sample.reportedVersion !== sample.gameVersion;
  const full = ok && count(sample.online) && count(sample.max) && sample.online! >= sample.max!;
  const now = new Date(sample.sampledAtMs).toLocaleTimeString("zh-CN", { hour12: false });
  const showCount = count(sample.online) && (ok || sample.status === "version-mismatch");
  const address = "127.0.0.1:" + sample.port;
  const [message, setMessage] = useState("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(address);
      setMessage("本机地址已复制，仅在这台 Mac 上可用。");
    } catch { setMessage("请选中上方的本机地址，手动复制。"); }
  }

  return <div className="join__stack">
    <section className="join__result" data-ok={ok && fresh && !conflicts && !full}>
      <div className="join__heading">
        <h3>{ok && fresh && !conflicts && !full ? <IconCheck /> : <IconMonitor />}
          {!fresh ? "检查结果已过期" : conflicts ? "游戏已响应，版本待核对" : full ? "游戏已响应，人数已达上限" : title}
        </h3>
        <span>{now} · 本机</span>
      </div>
      {fresh && <div className="join__stats">
        {sample.gameVersion && <span>配置 {sample.gameVersion}</span>}
        {sample.reportedVersion && <span>实际响应 {sample.reportedVersion}</span>}
        {showCount && <span>在线 {sample.online}{count(sample.max) ? " / " + sample.max : ""}</span>}
      </div>}
      {fresh && conflicts && <p>状态包未提供完整版本信息，请先核对游戏版本。</p>}
      {fresh && ok && !sample.reportedVersion && <p>服务端没有报告可识别的游戏版本。邀请使用实例配置中的版本。</p>}
      <p>{fresh ? hint : "服务器状态可能已变化。请重新检查，确认最新状态。"}</p>
      {fresh && (ok || sample.status === "disabled") && <div className="join__actions">
        <code>{address}</code><Button onClick={() => void copy()}>复制本机地址</Button>
      </div>}
      {fresh && message && <p>{message}</p>}
    </section>
  </div>;
}

export function JoinDialog({ instance, api, close, logs }: Props) {
  const { id, mcVersion, port } = instance;
  const [revision, refresh] = useState(0);
  const [response, setResponse] = useState<{ result?: JoinStatus; error?: string; expired?: boolean }>({});
  // Keep the invitation draft across explicit rechecks, never across instances.
  const [edition, setEdition] = useState<string | null>(null);
  const { result, error, expired } = response;
  const busy = !result && !error;
  const canInvite = result?.status === "ready" && !expired && !!result.gameVersion &&
    (!result.reportedVersion || result.gameVersion === result.reportedVersion);
  const type = instance.core.type;
  const build = instance.core.loaderVersion;

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    setResponse({});
    void Promise.resolve().then(async () => {
      if (signal.aborted) return;
      try {
        const sample = await api.checkJoin(id, signal);
        if (signal.aborted) return;
        if (!valid(sample, mcVersion, port)) {
          setResponse({ error: "检查结果与当前实例不符，请刷新概览后再试。" });
          return;
        }
        setResponse({ result: sample });
        if (sample.status === "ready" && (!sample.reportedVersion || sample.gameVersion === sample.reportedVersion)) {
          setEdition(gameEdition(sample.gameVersion, { type, loaderVersion: build }));
        }
        timer = setTimeout(() => setResponse({ result: sample, expired: true }), 60_000);
      } catch (cause) {
        if (!signal.aborted) setResponse({ error: failure(cause) });
      }
    });
    return () => { controller.abort(); clearTimeout(timer); };
  }, [api, id, mcVersion, port, revision, type, build]);

  return <Dialog open title="进服检查" onClose={close} footer={<>
    {logs && !busy && result?.status !== "ready" &&
      <Button variant="ghost" onClick={() => { close(); logs(); }}>查看启动日志</Button>}
    <Button disabled={busy} onClick={() => refresh(r => r + 1)}>重新检查</Button>
    <Button onClick={close}>完成</Button>
  </>}>
    <div className="join__stack">
      <div role="status" aria-live="polite">
        {busy && <Spinner label="正在核对游戏进程与状态" />}
        {error && <p className="join__error">{error}</p>}
        {result && <Summary key={revision} sample={result} fresh={!expired} />}
      </div>
      <p>仅检查这台 Mac 上的游戏状态。不会登录玩家账号，也不能确认其他设备能否加入。</p>
      {edition && <InviteCard edition={edition} enabled={canInvite} />}
    </div>
  </Dialog>;
}
