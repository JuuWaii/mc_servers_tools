import { useEffect, useState } from "react";
import type { ApiClient } from "../../api/client";
import type { InstanceDetail, Meta, ScheduleRecord, ScheduleRun, WorldRecord } from "../../api/types";
import { useAsync } from "../../app/hooks";
import { Button, ErrorState, Spinner } from "../../components/primitives";

const DAY_MS = 86_400_000;
const weekdays = [["MO", "周一"], ["TU", "周二"], ["WE", "周三"], ["TH", "周四"], ["FR", "周五"], ["SA", "周六"], ["SU", "周日"]];
const frequencyLabels = { MINUTELY: "按分钟", HOURLY: "按小时", DAILY: "每天", WEEKLY: "每周", custom: "自定义 RRULE" } as const;
type Frequency = keyof typeof frequencyLabels;
type Retention = "count" | "age" | "all";

function displayTime(milliseconds?: number | null, timezone?: string) {
  if (!milliseconds) return "—";
  return new Date(milliseconds).toLocaleString(undefined, timezone ? { timeZone: timezone } : undefined);
}

function runLabel(run: ScheduleRun) {
  if (run.state === "succeeded") {
    const consistency = run.consistency === "quiesced" ? " · 在线一致性备份" : run.consistency === "stopped" ? " · 停服备份" : "";
    return `成功${consistency}${run.retentionSkipped ? ` · 清理延期 ${run.retentionSkipped} 项` : ""}`;
  }
  if (run.state === "failed") return `失败 · ${run.errorCode ?? (run.reason === "save-confirm-timeout" ? "游戏保存确认超时" : "未收到游戏确认")}`;
  const reasons: Record<string, string> = {
    "hot-unavailable": "运行中无法创建一致性备份",
    "instance-busy": "实例正在执行其他操作",
    "storage-busy": "正在执行存档操作",
    "storage-unavailable": "备份功能暂不可用",
    "plan-updated": "计划在等待期间已修改",
    stopped: "游戏未运行",
  };
  return `延期 · ${reasons[run.reason?.split(":")[0] ?? ""] ?? "等待下一次计划"}`;
}

function retentionLabel(options: ScheduleRecord["snapshotOptions"]) {
  const policy = options?.retention;
  if (policy?.maxAgeMs) return `最近 ${Math.ceil(policy.maxAgeMs / DAY_MS)} 天`;
  if (policy?.keepLast != null) return `最近 ${policy.keepLast} 份`;
  return "全部保留";
}

export function SchedulesPanel({ api, meta, instance, onNotify, worlds = [] }: {
  api: ApiClient;
  meta: Meta | null;
  instance: InstanceDetail;
  onNotify: (message: string) => void;
  worlds?: WorldRecord[];
}) {
  const cap = meta?.capabilities.schedules;
  const canSave = cap?.save === true;
  const canBackup = cap?.snapshot === true && meta?.capabilities.backups === true;
  const enabled = canSave || canBackup;
  const [list, reload] = useAsync(() => enabled ? api.listSchedules(instance.id) : Promise.resolve({ items: [] }), [api, instance.id, enabled]);
  const [editing, setEditing] = useState<ScheduleRecord | null>(null);
  const [kind, setKind] = useState<"save" | "snapshot">(canSave ? "save" : "snapshot");
  const [frequency, setFrequency] = useState<Frequency>("DAILY");
  const [interval, setIntervalValue] = useState("1");
  const [time, setTime] = useState("03:00");
  const [day, setDay] = useState("MO");
  const [rrule, setRrule] = useState("FREQ=DAILY;BYHOUR=3;BYMINUTE=0");
  const [timezone, setTimezone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
  const [worldId, setWorldId] = useState("");
  const [worldChanged, setWorldChanged] = useState(false);
  const [retention, setRetention] = useState<Retention>("all");
  const [retentionChanged, setRetentionChanged] = useState(false);
  const [quantity, setQuantity] = useState("10");
  const [age, setAge] = useState("30");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    if (!enabled) return;
    const timer = setInterval(reload, 30_000);
    return () => clearInterval(timer);
  }, [enabled, reload]);
  if (!enabled) return null;

  function edit(item: ScheduleRecord) {
    setEditing(item);
    setKind(item.kind);
    const fields = Object.fromEntries(item.rrule.split(";").map(field => field.split("=")));
    const freq = fields.FREQ;
    if (freq === "MINUTELY" || freq === "HOURLY" || (["DAILY", "WEEKLY"].includes(freq ?? "") && fields.BYHOUR != null && !fields.BYDAY?.includes(","))) {
      setFrequency(freq as Frequency);
      setIntervalValue(fields.INTERVAL ?? "1");
      setTime(`${(fields.BYHOUR ?? "3").padStart(2, "0")}:${(fields.BYMINUTE ?? "0").padStart(2, "0")}`);
      setDay(fields.BYDAY ?? "MO");
    } else {
      setFrequency("custom");
    }
    setRrule(item.rrule);
    setTimezone(item.timezone);
    setWorldId(item.snapshotOptions?.worldId ?? "");
    setWorldChanged(false);
    setRetentionChanged(false);
    const policy = item.snapshotOptions?.retention;
    setRetention(policy?.maxAgeMs ? "age" : policy?.keepLast != null ? "count" : "all");
    if (policy?.maxAgeMs) setAge(String(Math.ceil(policy.maxAgeMs / DAY_MS)));
    if (policy?.keepLast != null) setQuantity(String(policy.keepLast));
    setError(null);
  }

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const [hour, minute] = time.split(":").map(Number);
      const clock = frequency === "DAILY" || frequency === "WEEKLY" ? `;BYHOUR=${hour};BYMINUTE=${minute}` : "";
      const weekday = frequency === "WEEKLY" ? `;BYDAY=${day}` : "";
      const rule = frequency === "custom" ? rrule : `FREQ=${frequency};INTERVAL=${Number(interval)}${clock}${weekday}`;
      const policy = retention === "count" ? { keepLast: Number(quantity) } : retention === "age" ? { keepLast: 0, maxAgeMs: Number(age) * DAY_MS } : null;
      const previous = editing?.snapshotOptions;
      const options = kind === "snapshot" ? {
        ...previous,
        mode: previous?.mode ?? "auto" as const,
        ...(worldChanged || !editing ? { worldId: worldId || undefined, worldRelPath: undefined } : {}),
        retention: retentionChanged || !editing ? policy : previous?.retention,
      } : undefined;
      if (editing) {
        await api.updateSchedule(instance.id, editing.id, { rrule: rule, timezone, snapshotOptions: options });
      } else {
        await api.createSchedule(instance.id, { kind, rrule: rule, timezone, enabled: true, snapshotOptions: options });
      }
      setEditing(null);
      onNotify("计划已保存");
      reload();
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(false);
    }
  }

  async function change(item: ScheduleRecord, remove = false) {
    setBusy(true);
    setError(null);
    try {
      if (remove) {
        await api.deleteSchedule(instance.id, item.id);
        if (editing?.id === item.id) setEditing(null);
        onNotify("计划已删除");
      } else {
        await api.updateSchedule(instance.id, item.id, { enabled: !item.enabled });
      }
      reload();
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="ai-pane">
      <div className="components__toolbar">
        <h2 className="section-title">自动保存和备份</h2>
        <Button variant="ghost" onClick={reload}>刷新计划</Button>
      </div>
      <form onSubmit={event => { event.preventDefault(); void save(); }}>
        <div className="ai-plan-form">
          <label className="field"><span className="field__label">计划类型</span>
            <select className="field__input" value={kind} disabled={editing !== null} onChange={event => setKind(event.target.value as typeof kind)}>
              {canSave ? <option value="save">自动保存</option> : null}
              {canBackup ? <option value="snapshot">自动备份</option> : null}
            </select>
          </label>
          <label className="field"><span className="field__label">频率</span>
            <select className="field__input" value={frequency} onChange={event => setFrequency(event.target.value as Frequency)}>
              {Object.entries(frequencyLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          {frequency === "custom" ? (
            <label className="field"><span className="field__label">RRULE</span><input className="field__input mono" required value={rrule} onChange={event => setRrule(event.target.value)} /></label>
          ) : (
            <label className="field"><span className="field__label">间隔</span><input className="field__input" type="number" min="1" max="365" required value={interval} onChange={event => setIntervalValue(event.target.value)} /></label>
          )}
          {frequency === "DAILY" || frequency === "WEEKLY" ? <label className="field"><span className="field__label">执行时间</span><input className="field__input" type="time" required value={time} onChange={event => setTime(event.target.value)} /></label> : null}
          {frequency === "WEEKLY" ? <label className="field"><span className="field__label">星期</span><select className="field__input" value={day} onChange={event => setDay(event.target.value)}>{weekdays.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label> : null}
          <label className="field"><span className="field__label">时区</span><input className="field__input" required value={timezone} onChange={event => setTimezone(event.target.value)} /></label>
          {kind === "snapshot" ? <>
            <label className="field"><span className="field__label">备份世界</span><select className="field__input" value={worldId} onChange={event => { setWorldId(event.target.value); setWorldChanged(true); }}>
              <option value="">主世界</option>
              {worlds.map(world => <option key={world.id} value={world.id}>{world.levelName ?? world.relPath}</option>)}
            </select></label>
            <label className="field"><span className="field__label">自动备份保留方式</span>
              <select className="field__input" value={retention} onChange={event => { setRetention(event.target.value as Retention); setRetentionChanged(true); }}>
                <option value="all">全部保留</option><option value="count">按数量保留</option><option value="age">按时间保留</option>
              </select>
            </label>
            {retention === "count" ? <label className="field"><span className="field__label">保留份数</span><input className="field__input" type="number" min="1" required value={quantity} onChange={event => { setQuantity(event.target.value); setRetentionChanged(true); }} /></label> : null}
            {retention === "age" ? <label className="field"><span className="field__label">保留天数</span><input className="field__input" type="number" min="1" max="36500" required value={age} onChange={event => { setAge(event.target.value); setRetentionChanged(true); }} /></label> : null}
          </> : null}
        </div>
        {kind === "snapshot" ? <p className="field-hint">清理只影响该世界的自动备份，并保留至少一份。无法在线一致性备份时，本次任务延期到下一次计划。</p> : null}
        <div className="table-actions">
          <Button type="submit" disabled={busy || (kind === "save" ? !canSave : !canBackup)}>保存计划</Button>
          {editing ? <Button variant="ghost" onClick={() => setEditing(null)} disabled={busy}>取消编辑</Button> : null}
        </div>
      </form>
      {error ? <ErrorState error={error} compact /> : null}
      {list.status === "loading" && !list.data ? <Spinner label="读取计划" /> : null}
      {list.status === "error" ? <ErrorState error={list.error} onRetry={reload} compact /> : null}
      {list.status === "success" && !list.data?.items.length ? <p className="section-hint">暂无计划。</p> : null}
      {list.data?.items.length ? (
        <table className="table">
          <thead><tr><th>计划</th><th>下次执行</th><th>上次结果</th><th>操作</th></tr></thead>
          <tbody>{list.data.items.map(item => (
            <tr key={item.id}>
              <td>{item.kind === "save" ? "自动保存" : "自动备份"}{item.kind === "snapshot" ? ` · ${retentionLabel(item.snapshotOptions)}` : ""}<br /><small>{item.rrule} · {item.timezone}</small></td>
              <td>{item.enabled ? displayTime(item.nextRunAtMs, item.timezone) : "已暂停"}</td>
              <td>{item.lastResult ? <>{runLabel(item.lastResult)}<br /><small>{displayTime(item.lastRunAtMs, item.timezone)}</small></> : "暂无运行记录"}
                {item.history?.length ? <details><summary>运行历史</summary><ul>{item.history.map((run, index) => <li key={`${run.atMs}-${index}`}>{displayTime(run.atMs, item.timezone)} · {runLabel(run)}</li>)}</ul></details> : null}
              </td>
              <td><div className="table-actions">
                <Button variant="ghost" disabled={busy} onClick={() => edit(item)}>编辑计划</Button>
                <Button variant="ghost" disabled={busy} onClick={() => void change(item)}>{item.enabled ? "暂停" : "启用"}</Button>
                <Button variant="ghost" disabled={busy} onClick={() => void change(item, true)}>删除计划</Button>
              </div></td>
            </tr>
          ))}</tbody>
        </table>
      ) : null}
    </section>
  );
}
