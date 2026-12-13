import { useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import { Button } from "../../components/primitives";
import type { Parallelism, TransferList } from "./types";

const presets = [0, 512, 1024, 2048, 5120, 10240];
function rate(value: number) {
  if (!value) return "不限速";
  return value % 1024 === 0 ? value / 1024 + " MiB/s" : value + " KiB/s";
}

function customRate(text: string, unit: string) {
  if (!/^\d{1,7}(?:\.\d{1,10})?$/.test(text)) return null;
  const value = Number(text) * (unit === "MiB/s" ? 1024 : 1);
  return Number.isSafeInteger(value) && value >= 1 && value <= 1048576 ? value : null;
}

type Props = { data: TransferList; client: ApiClient; reload: () => void };

export function TransferSettings({ data, client, reload }: Props) {
  const [custom, setCustom] = useState<string | null>(null);
  const [unit, setUnit] = useState("MiB/s");
  const [error, setError] = useState(false);
  const [saving, setSaving] = useState(false);
  const pending = useRef(false);
  const limit = data.limitKiBps;
  const editable = data.resumable && data.canConfigure;
  const value = customRate(custom ?? "", unit);
  const invalid = !!custom && !value;

  async function save(change: () => Promise<unknown>, closeEditor = false) {
    if (pending.current || !editable) return;
    pending.current = true;
    setSaving(true);
    setError(false);
    try {
      await change();
      if (closeEditor) setCustom(null);
    } catch { setError(true); }
    finally {
      pending.current = false;
      setSaving(false);
      reload();
    }
  }

  function selectLimit(option: string) {
    if (option === "custom") {
      setCustom("");
      setError(false);
    } else if (Number(option) === limit) setCustom(null);
    else void save(() => client.setTransferLimit(Number(option)), true);
  }

  return <>
    <div className="transfer-options">
      {limit !== undefined && (editable ? <label>全局总限速
        <select value={custom === null ? String(limit) : "custom"} disabled={saving}
          onChange={event => selectLimit(event.currentTarget.value)}>
          {!presets.includes(limit) && <option value={limit}>{rate(limit)}</option>}
          {presets.map(preset => <option key={preset} value={preset}>{rate(preset)}</option>)}
          <option value="custom">自定义…</option>
        </select>
      </label> : <span>全局总限速 · {rate(limit)}</span>)}
      {data.resumable && (editable ? <label>每个大文件
        <select value={data.parallelism} disabled={saving} onChange={event => {
          const lanes = Number(event.currentTarget.value) as Parallelism;
          void save(() => client.setTransferParallelism(lanes));
        }}>
          <option value="1">单连接 · 保守</option>
          <option value="2">双连接 · 均衡</option>
          <option value="4">四连接 · 加速</option>
        </select>
      </label> : <span>每个大文件最多 {data.parallelism} 个连接</span>)}
    </div>
    {limit !== undefined && editable && custom !== null && <form className="transfer-custom" onSubmit={event => {
      event.preventDefault();
      if (value) void save(() => client.setTransferLimit(value), true);
    }}>
      <span>当前 · {rate(limit)}</span>
      <input autoFocus aria-label="自定义总限速" inputMode="decimal" value={custom} maxLength={18}
        aria-invalid={invalid} aria-describedby="transfer-limit-hint" disabled={saving}
        onChange={event => setCustom(event.currentTarget.value)} />
      <select aria-label="限速单位" value={unit} disabled={saving} onChange={event => setUnit(event.currentTarget.value)}>
        <option>MiB/s</option><option>KiB/s</option>
      </select>
      <Button type="submit" variant="primary" disabled={saving || !value}>应用限速</Button>
      <Button type="button" disabled={saving} onClick={() => setCustom(null)}>返回</Button>
      <span id="transfer-limit-hint" role={invalid ? "alert" : undefined}>
        请输入 1 KiB/s 至 1024 MiB/s，换算后须为整数 KiB/s。
      </span>
    </form>}
    {error && <p role="alert">未能确认设置，正在重新读取当前值。</p>}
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
