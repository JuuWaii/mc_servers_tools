import { useEffect, useRef, useState, type Ref } from "react";
import type { ApiClient } from "../../api/client";
import { Button } from "../../components/primitives";
import type { Parallelism, TransferList } from "./types";

import { customRate, presets, rate } from "./transferLimit";
import { connectionInfo } from "./LiveConnections";
import { DailyLimitSettings } from "./DailyLimitSettings";

type Props = { data: TransferList; client: ApiClient; reload: () => void };

const reasons = {
  disabled: "开服限速已关闭",
  idle: "当前后台没有正在运行的服务器",
  game: "本机开服中，已启用开服限速",
  normal: "本机开服中，普通限速更低或相同",
  daily: "正在使用时段限速",
};

type Policy = "normal" | "game";

export function TransferSettings({ data, client, reload, connectionsRef }: Props & { connectionsRef?: Ref<HTMLSelectElement> }) {
  const [custom, setCustom] = useState<{ policy: Policy; text: string; unit: string } | null>(null);
  const [error, setError] = useState(false);
  const [saving, setSaving] = useState(false);
  const pending = useRef(false);
  const restoreFocus = useRef<HTMLSelectElement | null>(null);
  const limit = data.limitKiBps;
  const gameLimit = data.canConfigure ? data.gameLimitKiBps : undefined;
  const editable = data.resumable && data.canConfigure;
  const sharedCap = editable && data.canAdjustParallelism === true && (data.effectiveLimitKiBps ?? 0) > 0 &&
    data.items.some(item => connectionInfo(item));
  const value = custom && customRate(custom.text, custom.unit);
  const invalid = !!custom?.text && !value;
  const current = custom?.policy === "game" ? gameLimit : limit;

  useEffect(() => {
    if (!custom && !saving && restoreFocus.current) {
      restoreFocus.current.focus();
      restoreFocus.current = null;
    }
  }, [custom, saving]);

  async function save(change: () => Promise<unknown>, closeEditor = false) {
    if (pending.current || !editable) return false;
    pending.current = true;
    setSaving(true);
    setError(false);
    try {
      await change();
      if (closeEditor) setCustom(null);
      return true;
    } catch { setError(true); return false; }
    finally {
      pending.current = false;
      setSaving(false);
      reload();
    }
  }

  function saveLimit(policy: Policy, next: number) {
    if (policy === "game" && gameLimit === undefined) return;
    void save(() => policy === "game" ? client.setGameTransferLimit(next) : client.setTransferLimit(next), true);
  }

  function limitControl(policy: Policy, saved: number) {
    const game = policy === "game";
    const title = game ? "开服限速" : gameLimit === undefined ? "全局总限速" : "普通限速";
    const format = (n: number) => game && n === 0 ? "关闭" : rate(n);
    if (!editable) return <span>{title} · {format(saved)}{!data.canConfigure && "（常规设置）"}</span>;
    return <label>{title}
      <select value={custom?.policy === policy ? "custom" : String(saved)} disabled={saving}
        onChange={event => {
          const select = event.currentTarget;
          if (select.value === "custom") {
            restoreFocus.current = select;
            setCustom({ policy, text: "", unit: "MiB/s" });
            setError(false);
          } else if (Number(select.value) === saved) setCustom(null);
          else {
            restoreFocus.current = select;
            saveLimit(policy, Number(select.value));
          }
        }}>
        {!presets.includes(saved) && <option value={saved}>{format(saved)}</option>}
        {presets.map(n => <option key={n} value={n}>{format(n)}</option>)}
        <option value="custom">自定义…</option>
      </select>
    </label>;
  }

  return <>
    <div className="transfer-options">
      {limit !== undefined && limitControl("normal", limit)}
      {gameLimit !== undefined && limitControl("game", gameLimit)}
      {data.resumable && (editable ? <label>下载连接
        <select ref={connectionsRef} aria-describedby="transfer-parallelism-hint" value={data.parallelism} disabled={saving} onChange={event => {
          const lanes = Number(event.currentTarget.value) as Parallelism;
          void save(() => client.setTransferParallelism(lanes));
        }}>
          <option value="1">单连接 · 保守</option>
          <option value="2">双连接 · 均衡</option>
          <option value="4">四连接 · 加速</option>
        </select>
      </label> : <span>下载连接上限 · 每项 {data.parallelism} 个</span>)}
      {editable && data.dailyLimit !== undefined &&
        <DailyLimitSettings data={data} disabled={saving}
          save={next => save(() => client.setDailyTransferLimit(next))} />}
    </div>
    {gameLimit !== undefined && data.effectiveLimitKiBps !== undefined && data.limitReason &&
      <div className="transfer-effective" role="status">
        <strong>当前总上限 · {rate(data.effectiveLimitKiBps)}</strong>
        <span>{reasons[data.limitReason]}</span>
        {sharedCap && <span>所有连接共享总上限，调高连接数不会提高限速值。</span>}
        {data.dailyLimitActive && data.limitReason !== "daily" && <span>当前在限速时段内，已按较低的上限执行</span>}
      </div>}
    {current !== undefined && editable && custom && <form key={custom.policy} className="transfer-custom" onSubmit={event => {
      event.preventDefault();
      if (value) saveLimit(custom.policy, value);
    }} onKeyDown={event => {
      if (event.key === "Escape" && !saving && !event.nativeEvent.isComposing) {
        event.preventDefault();
        setCustom(null);
      }
    }}>
      <span>{custom.policy === "game" ? "开服限速" : "普通限速"} · {custom.policy === "game" && !current ? "关闭" : rate(current)}</span>
      <input autoFocus aria-label={custom.policy === "game" ? "自定义开服限速" : "自定义总限速"}
        inputMode="decimal" value={custom.text} maxLength={18}
        aria-invalid={invalid} aria-describedby="transfer-limit-hint" disabled={saving}
        onChange={event => setCustom({ ...custom, text: event.currentTarget.value })} />
      <select aria-label="限速单位" value={custom.unit} disabled={saving}
        onChange={event => setCustom({ ...custom, unit: event.currentTarget.value })}>
        <option>MiB/s</option><option>KiB/s</option>
      </select>
      <Button type="submit" variant="primary" disabled={saving || !value}>应用限速</Button>
      <Button type="button" disabled={saving} onClick={() => setCustom(null)}>返回</Button>
      <span id="transfer-limit-hint" role={invalid ? "alert" : undefined}>
        请输入 1 KiB/s 至 1024 MiB/s，换算后须为整数 KiB/s。
      </span>
    </form>}
    {error && <p role="alert">未能确认设置，请核对当前上限后再试。</p>}
  </>;
}

export function QueueControls({ data, client, reload }: Props) {
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [message, setMessage] = useState("");
  const canPause = data.items.filter(item => item.pausable && item.state !== "paused").length;
  const canResume = data.items.filter(item => item.pausable && item.state === "paused" && item.batchPaused).length;
  if (!data.canControlQueue || (!canPause && !canResume && !message)) return null;

  async function control(action: "pause" | "resume") {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setMessage("");
    try {
      const result = await client.controlTransferQueue(action);
      setMessage(result.changed ? (action === "pause" ? "已暂停 " : "已恢复 ") + result.changed + " 项" : "队列已变化，未更改任务");
    } catch { setMessage("操作结果待核对，请查看最新队列"); }
    finally {
      pending.current = false;
      setBusy(false);
      reload();
    }
  }

  return <div className="transfer-queue">
    <span role="status">{message}</span>
    <Button disabled={busy || !canPause} onClick={() => void control("pause")}>全部暂停（{canPause}）</Button>
    <Button disabled={busy || !canResume} onClick={() => void control("resume")}>恢复队列（{canResume}）</Button>
  </div>;
}
