import { useEffect, useState } from "react";
import type { ApiClient } from "../../api/client";
import { describeApiError } from "../../api/errors";
import type { InstanceDetail, Meta } from "../../api/types";
import { Dialog } from "../../components/dialog";
import { Button } from "../../components/primitives";
import { ConsolePanel } from "../console/ConsolePanel";
import type { PlayerAction, PlayerRoster } from "./player-types";
import "./player-console.css";

const LABELS: Record<PlayerAction, string> = {
  op: "授予 OP",
  deop: "撤销 OP",
  kick: "踢出",
  ban: "封禁",
  pardon: "解封",
};

const REASON_LABELS = {
  "not-running": "实例未运行",
  "hot-backup": "热备期间暂停查询",
  "roster-unavailable": "暂未取得服务端玩家列表",
};

export function PlayerConsolePanel({ api, instance, meta, onNotify, logSequence, onLocateLog }: {
  api: ApiClient; instance: InstanceDetail; meta: Meta | null; onNotify: (message: string) => void;
  logSequence?: number;
  onLocateLog?: (seq?: number) => void;
}) {
  const [roster, setRoster] = useState<PlayerRoster | null>(null);
  const [pollError, setPollError] = useState<unknown>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  const [target, setTarget] = useState("");
  const [action, setAction] = useState<PlayerAction>("op");
  const [reason, setReason] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const [confirm, setConfirm] = useState(false);
  const running = instance.state === "running";
  useEffect(() => {
    setConfirm(false);
    setRoster(null);
    setPollError(null);
    setActionError(null);
    if (!running) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const result = await api.getPlayerRoster(instance.id, controller.signal);
        if (!controller.signal.aborted) {
          setRoster(result);
          setPollError(null);
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          setRoster(null);
          setPollError(error);
        }
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void refresh(), 2000);
      }
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [api, instance.id, running, instance.isolation?.startedAtMs]);

  const canOperate = running && meta?.canOperateInstances !== false && roster?.canOperate === true
    && roster.reason !== "hot-backup" && roster.reason !== "not-running";
  const names = roster?.players ?? [];
  const validPlayer = /^[A-Za-z0-9_]{1,16}$/.test(target);
  const hasReason = action === "ban" || action === "kick";

  async function changePlayer() {
    if (!validPlayer || !canOperate || !running || submitting) return;
    setConfirm(false);
    setSubmitting(true);
    setActionError(null);
    try {
      const result = await api.performPlayerAction(instance.id, {
        action, player: target, ...(hasReason && reason.trim() ? { reason: reason.trim() } : {}),
      });
      if (!result.accepted) throw new Error("服务端未接收玩家操作");
      onNotify(`已向 ${instance.name} 提交「${LABELS[action]} ${target}」，请查看终端回显。`);
    } catch (error) {
      setActionError(error);
    } finally {
      setSubmitting(false);
    }
  }

  return <>
    <section aria-labelledby="online-players-title" className="players-panel">
      <div className="players-panel__head">
        <h2 id="online-players-title" tabIndex={-1} className="section-title">在线玩家</h2>
        {running ? <span className="chip">{roster?.online == null ? "人数未知" : `${roster.online} / ${roster.max}`}</span>
          : <span className="section-hint">开服后可查看玩家和发送命令。</span>}
      </div>
      {running && <>
      {pollError ? <p className="inline-note" role="alert">{describeApiError(pollError).title}</p> : null}
      {roster?.reason ? <p className="section-hint" role="status">{REASON_LABELS[roster.reason]}</p> : null}
      {!roster && !pollError ? <p className="section-hint" role="status">正在读取玩家列表</p> : null}
      {roster?.players?.length === 0 ? <p className="section-hint" role="status">当前没有在线玩家</p> : null}
      {names.length > 0 ? <ul className="chip-list" aria-label="在线玩家列表">
        {names.map((name) => <li key={name}>
          {canOperate
            ? <Button variant="secondary" onClick={() => setTarget(name)} aria-pressed={target === name}>{name}</Button>
            : <span className="chip">{name}</span>}
        </li>)}
      </ul> : null}
      {canOperate ? <form className="players-panel__form" aria-label="玩家管理" onSubmit={(event) => { event.preventDefault(); if (validPlayer && !submitting) setConfirm(true); }}>
        <label className="field">
          <span className="field__label">玩家名</span>
          <input className="field__input" value={target} onChange={(event) => setTarget(event.target.value.trim())} maxLength={16}
            type="text" placeholder="选择在线玩家或填写名称" autoComplete="off" required />
        </label>
        <div className="field">
          <label htmlFor="player-management-action" className="field__label">操作</label>
          <select id="player-management-action" className="field__input" value={action} onChange={(event) => {
            setAction(event.target.value as PlayerAction);
            setReason("");
          }}>
            {Object.entries(LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </div>
        {hasReason ? <label className="field">
          <span className="field__label">原因（可选）</span>
          <input className="field__input" value={reason} onChange={(event) => setReason(event.target.value)} maxLength={160} />
        </label> : null}
        <Button type="submit" variant="secondary" disabled={!validPlayer || !running || submitting}>
          {submitting ? "提交中…" : LABELS[action]}
        </Button>
      </form> : roster ? <p className="section-hint">当前会话只有读取权限。</p> : null}
      {actionError ? <p className="inline-note" role="alert">{describeApiError(actionError).title}：{describeApiError(actionError).detail}</p> : null}
      <Dialog open={confirm && canOperate} destructive title="确认玩家操作" onClose={() => setConfirm(false)}
        footer={<><Button data-cancel="true" onClick={() => setConfirm(false)}>取消</Button>
          <Button variant="danger" onClick={() => void changePlayer()} disabled={submitting || !validPlayer}>确认{LABELS[action]}</Button></>}>
        <p>在「{instance.name}」对 <strong>{target}</strong> 执行「{LABELS[action]}」？</p>
        {action === "op" && <p>此玩家将获得服务器管理员权限。</p>}
        {hasReason && reason.trim() && <p>原因　{reason}</p>}
      </Dialog>
      </>}
    </section>
    <ConsolePanel api={api} meta={meta} instance={instance} onNotify={onNotify} canOperate={canOperate} players={names}
      logSequence={logSequence} onLocateLog={onLocateLog} />
  </>;
}
