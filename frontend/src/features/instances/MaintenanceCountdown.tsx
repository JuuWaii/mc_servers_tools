import { useEffect, useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import type { MaintenanceCountdown, MaintenanceDelay, MaintenanceSnapshot } from "../../api/types";
import { ApiError } from "../../api/errors";
import { useVisibleRead } from "../../app/useVisibleRead";
import { Button, ErrorState } from "../../components/primitives";
import { Dialog } from "../../components/dialog";
import "./maintenance-countdown.css";

export type Delay = 0 | MaintenanceDelay;
const intervals: Delay[] = [0, 60, 300, 600, 1800];

export function DelayPicker({ action, delay, setDelay, busy, active }: {
  action: "stop" | "restart"; delay: Delay; setDelay: (value: Delay) => void;
  busy: boolean; active: boolean;
}) {
  const label = action === "stop" ? "停服" : "重启";
  return <div className="maintenance-picker">
    <label className="field">
      <span className="field__label">执行时间</span>
      <select className="field__input" value={delay} disabled={busy} onChange={event => {
        const choice = intervals.find(item => String(item) === event.target.value);
        if (choice !== undefined) setDelay(choice);
      }}>
        {intervals.map(item => <option key={item} value={item} disabled={active && item !== 0}>
          {item ? `${item / 60} 分钟后` : "立即执行"}
        </option>)}
      </select>
    </label>
    <p className="section-hint">{active
      ? "已有维护计划。要改时间，请先取消倒计时。立即操作会改变当前进程，原计划将失效。"
      : delay ? `后台将向游戏内发送${label}提醒。只对当前进程生效，关闭控制台后仍会倒计时。可在执行前取消。`
      : "选择稍后执行，可先在游戏里通知在线玩家。"}</p>
  </div>;
}

const active = (job?: MaintenanceCountdown | null) => job?.state === "waiting" || job?.state === "executing";

export function useMaintenance(api: ApiClient, id: string, enabled: boolean, running: boolean) {
  const [revision, refresh] = useState(0);
  const [read, reload] = useVisibleRead(signal => api.getMaintenance(id, signal),
    [api, id, running, revision], {
      enabled,
      interval: ({ data, error }) => {
        if (error instanceof ApiError && [401, 403, 404].includes(error.status)) return undefined;
        const job = data?.countdown;
        if (job?.state === "executing") return 2000;
        if (job?.state === "waiting") return Math.max(1000, Math.min(6000, job.dueAtMs - data!.nowMs));
        return running ? 20000 : undefined;
      },
    });
  const [changed, setChanged] = useState<{ id: string; api: ApiClient; value: MaintenanceSnapshot; at: number } | null>(null);
  useEffect(() => {
    if (!enabled || read.status !== "loading" || read.data) setChanged(null);
  }, [enabled, read.status, read.data]);
  const fallback = enabled && changed?.api === api && changed.id === id && read.status === "loading" && !read.data ? changed : null;
  const snapshot = read.data ?? fallback?.value;
  const at = read.loadedAtMs ?? fallback?.at;
  const job = snapshot?.countdown;
  function update(value: MaintenanceSnapshot) {
    setChanged({ id, api, value, at: Date.now() });
    // Discard every pending pre-mutation read, even on the same instance.
    refresh(n => n + 1);
  }
  return { job, at, snapshot, active: active(job), update, reload, read };
}

const explanations: Record<string, string> = {
  "process-changed": "原进程已变化或无法核对，计划不会用于新的进程。",
  "access-lost": "创建计划的会话已失效或失去权限，请重新核对服务器状态。",
  busy: "有备份或其他维护任务占用实例，请等任务结束再试。",
  "launch-changed": "启动条件已变化，请重新检查 Java、核心和开服准备。",
  missed: "已错过执行时间，请重新安排。",
  shutdown: "后台正在退出，本次计划已终止。",
  memory: "重启时内存预算不足，请在「概览 → 内存设置」刷新采样。",
  timeout: "正常退出或重启超时，请先查看实例状态和日志。",
  "save-unconfirmed": "无法确认保存和正常退出。请核对日志和存档后再开服。",
};

function outcome(job: MaintenanceCountdown) {
  const name = job.action === "stop" ? "停服" : "重启";
  if (job.state === "succeeded") return job.action === "stop" ? "已按计划停服" : "已按计划重新启动进程";
  if (job.state === "cancelled") return name + "倒计时已取消";
  if (job.state === "executing") return "正在按计划" + name;
  if (job.state === "waiting") return name + "倒计时";
  return "未能确认按计划" + name;
}

function Remaining({ seconds }: { seconds: number }) {
  return seconds <= 0 ? <span>等待后台确认</span>
    : <span className="maintenance-clock" role="timer">{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}</span>;
}

export function MaintenanceStatus({ api, id, control, canOperate, onChanged }: {
  api: ApiClient; id: string; control: ReturnType<typeof useMaintenance>; canOperate: boolean; onChanged: () => void;
}) {
  const { job, at, snapshot, active: pending, reload, update, read } = control;
  const [now, tick] = useState(Date.now);
  const [dismissed, dismiss] = useState("");
  const [confirmId, confirm] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const previous = useRef<string | null>(null);
  const waiting = job?.state === "waiting";
  useEffect(() => {
    if (!waiting) return;
    let interval: number | undefined;
    const sync = () => {
      window.clearInterval(interval);
      if (!document.hidden) {
        tick(Date.now());
        interval = window.setInterval(() => tick(Date.now()), 1000);
      }
    };
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => { window.clearInterval(interval); document.removeEventListener("visibilitychange", sync); };
  }, [waiting, job?.id]);
  useEffect(() => {
    if (pending && job) previous.current = job.id;
    else if (snapshot && previous.current) {
      previous.current = null;
      onChanged();
    }
  }, [pending, snapshot, job, onChanged]);
  useEffect(() => {
    if (job?.id !== confirmId || !waiting || !canOperate) {
      confirm(null);
      setError(null);
    }
  }, [job?.id, confirmId, waiting, canOperate]);

  if (read.status === "error") return <div className="maintenance-strip" data-tone="warning">
    <span>未能读取维护计划。请先确认是否已有倒计时。</span>
    <Button variant="ghost" onClick={reload}>重新读取计划</Button>
  </div>;
  if (!job || !snapshot || at == null || (job.id === dismissed && !pending)) return null;
  // Relative server time also works if the remote server is in another time zone.
  const seconds = Math.ceil((job.dueAtMs - snapshot.nowMs - Math.max(0, now - at)) / 1000);
  const cancellable = canOperate && waiting && seconds > 0;
  async function cancel() {
    if (!confirmId || busy || !cancellable || job?.id !== confirmId) return;
    setBusy(true);
    try {
      const result = await api.cancelMaintenance(id, confirmId);
      if (result.countdown?.id !== confirmId || result.countdown.state !== "cancelled") throw new Error();
      confirm(null);
      update(result);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught : new Error("取消结果未确认，请核对当前计划。"));
      reload();
    } finally {
      setBusy(false);
    }
  }
  const warning = job.state === "failed" || (pending && job.notice === "unavailable");
  return <>
    <div className="maintenance-strip" data-tone={warning ? "warning" : "default"}>
      <strong>{outcome(job)}</strong>
      {job.state === "failed" && <span>{job.reason && Object.hasOwn(explanations, job.reason)
        ? explanations[job.reason] : "请核对实例状态、日志和启动条件。"}</span>}
      {waiting && <Remaining seconds={seconds} />}
      {pending && <span>{job.notice === "sent" ? "已提交游戏内提醒" : "未确认游戏内提醒，请自行通知玩家"}</span>}
      {cancellable && <Button onClick={() => confirm(job.id)} disabled={busy}>取消倒计时</Button>}
      {!pending && <Button variant="ghost" onClick={() => dismiss(job.id)}>收起结果</Button>}
    </div>
    <Dialog open={cancellable && confirmId === job.id}
      title={job.action === "restart" ? "取消计划重启？" : "取消计划停服？"}
      description="仅取消这一次安排。当前服务器会继续运行。"
      onClose={() => { if (!busy) confirm(null); }}
      footer={<>
        <Button variant="secondary" disabled={busy} data-cancel="true" onClick={() => confirm(null)}>保留计划</Button>
        <Button variant="primary" disabled={busy} onClick={() => void cancel()}>{busy ? "取消中…" : "确认取消倒计时"}</Button>
      </>}>
      {error ? <ErrorState error={error} compact /> : <p>后台会尝试在游戏内通知玩家取消了这次安排。</p>}
    </Dialog>
  </>;
}
