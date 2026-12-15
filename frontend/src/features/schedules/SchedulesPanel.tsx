import { useState } from "react";
import type { ApiClient } from "../../api/client";
import type { InstanceDetail, Meta, ScheduleRecord, ScheduleRun, WorldRecord } from "../../api/types";
import { useVisibleRead } from "../../app/useVisibleRead";
import { ScheduledCleanupDialog, ScheduledRulePreview } from "../archive/ScheduledCleanupDialog";
import { Dialog } from "../../components/dialog";
import { Button, EmptyState, ErrorState, Spinner, formatBytes } from "../../components/primitives";

const DAY_MS = 86_400_000;
const weekdays = { MO: "周一", TU: "周二", WE: "周三", TH: "周四", FR: "周五", SA: "周六", SU: "周日" };
const frequencyLabels = { DAILY: "每天", WEEKLY: "每周", HOURLY: "按小时", MINUTELY: "按分钟", custom: "自定义" } as const;
const defaultRule = "FREQ=DAILY;BYHOUR=3;BYMINUTE=0";
type Frequency = keyof typeof frequencyLabels;
type Retention = "count" | "age" | "all";
type ScheduleKind = ScheduleRecord["kind"];

function displayTime(milliseconds: number | null | undefined, timezone: string) {
  if (!milliseconds) return "暂无";
  const options = { dateStyle: "short", timeStyle: "short" } as const;
  try { return new Date(milliseconds).toLocaleString("zh-CN", { ...options, timeZone: timezone }); }
  catch { return new Date(milliseconds).toLocaleString("zh-CN", options); }
}

function runLabel(run: ScheduleRun) {
  if (run.state === "skipped" && run.reason === "save-unsupported") return "已跳过 · 当前核心不支持定时保存";
  if (run.state === "succeeded") {
    const consistency = run.consistency === "quiesced" ? " · 在线备份" : run.consistency === "stopped" ? " · 停服备份" : "";
    return `成功${consistency}${run.retentionSkipped ? ` · 有 ${run.retentionSkipped} 份旧备份待清理` : ""}`;
  }
  if (run.state === "failed") {
    const failures: Record<string, string> = {
      "save-confirm-timeout": "等待游戏保存确认超时", "save-confirm-missing": "游戏未确认保存",
      STORAGE_INSUFFICIENT_SPACE: "磁盘空间不足", STORAGE_INVALID_WORLD: "找不到目标世界", LOCK_TIMEOUT: "实例繁忙",
      STORAGE_RESTORE_RECOVERY_REQUIRED: "上次恢复尚未确认",
    };
    return `失败 · ${failures[run.reason ?? ""] ?? failures[run.errorCode ?? ""] ?? "请在任务中查看原因"}`;
  }
  const reasons: Record<string, string> = {
    "hot-unavailable": "当前无法在线备份", "instance-busy": "实例正在执行其他操作", "storage-busy": "已有存档操作",
    "storage-unavailable": "备份暂不可用", "plan-updated": "计划已更新", stopped: "游戏未运行",
  };
  return `已延期 · ${reasons[run.reason?.split(":")[0] ?? ""] ?? "等待下次执行"}`;
}

function retentionLabel(options: ScheduleRecord["snapshotOptions"]) {
  const policy = options?.retention;
  const terms = [];
  if (policy && (policy.keepLast ?? 24) > 0) terms.push(`最近 ${policy.keepLast ?? 24} 份`);
  if (policy?.maxAgeMs != null) terms.push(`最近 ${Math.ceil(policy.maxAgeMs / DAY_MS)} 天`);
  const labels = [terms.join(" 或 ") || (policy ? "保留最新一份" : "全部保留")];
  if (policy?.maxTotalBytes != null) labels.push(`容量上限 ${formatBytes(policy.maxTotalBytes)}`);
  if (policy?.protectIds?.length) labels.push(`指定保护 ${policy.protectIds.length} 份`);
  return labels.join(" · ");
}

function ruleFields(raw: string) {
  const fields = Object.fromEntries(raw.split(";").map(field => field.trim().toUpperCase().split("=").map(part => part.trim())));
  const freq = fields.FREQ;
  const day = fields.BYDAY as keyof typeof weekdays;
  const fixedClock = fields.BYHOUR != null && fields.BYMINUTE != null;
  const simple = freq === "MINUTELY" || freq === "HOURLY" || (fixedClock && (freq === "DAILY" || (freq === "WEEKLY" && day in weekdays)));
  return {
    frequency: simple ? freq as Frequency : "custom" as const,
    time: `${(fields.BYHOUR ?? "3").padStart(2, "0")}:${(fields.BYMINUTE ?? "0").padStart(2, "0")}`,
    interval: fields.INTERVAL ?? "1",
    day: day in weekdays ? day : "MO" as const,
  };
}

function frequencySummary(rule: string) {
  const { frequency, time, interval, day } = ruleFields(rule);
  const every = Number(interval);
  if (frequency === "DAILY") return every === 1 ? `每天 ${time}` : `每 ${every} 天 ${time}`;
  if (frequency === "WEEKLY") return every === 1 ? `${weekdays[day]} ${time}` : `每 ${every} 周 · ${weekdays[day]} ${time}`;
  if (frequency === "HOURLY") return `每 ${every} 小时`;
  if (frequency === "MINUTELY") return `每 ${every} 分钟`;
  return "自定义执行时间";
}

function worldOption(world: WorldRecord) {
  return world.levelName && world.levelName !== world.relPath ? `${world.levelName}（${world.relPath}）` : world.relPath;
}

function planName(kind: ScheduleKind) {
  return kind === "save" ? "自动保存" : "自动备份";
}

export function SchedulesPanel({ api, meta, instance, onNotify, worlds = [], onCleanup }: {
  api: ApiClient;
  meta: Meta | null;
  instance: InstanceDetail;
  onNotify: (message: string) => void;
  worlds?: WorldRecord[];
  onCleanup?: () => void;
}) {
  const cap = meta?.capabilities.schedules;
  const shutdownOnly = instance.saveRestriction === "folia-shutdown-only";
  const canSave = cap?.save === true && !shutdownOnly;
  const canBackup = cap?.snapshot === true && meta?.capabilities.backups === true;
  const enabled = cap?.save === true || canBackup;
  const [list, reload] = useVisibleRead(signal => api.listSchedules(instance.id, signal), [api, instance.id],
    { enabled, interval: 30_000 });
  const [editor, setEditor] = useState<ScheduleRecord | "new" | null>(null);
  const [cleanup, setCleanup] = useState<ScheduleRecord | null>(null);
  const selectedPolicy = cleanup?.snapshotOptions?.retention;
  const [deleting, setDeleting] = useState<ScheduleRecord | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  if (!enabled) return null;

  async function change(item: ScheduleRecord, remove = false) {
    setBusy(true);
    setError(null);
    try {
      if (remove) {
        await api.deleteSchedule(instance.id, item.id);
        setDeleting(null);
        onNotify("计划已删除");
      } else {
        await api.updateSchedule(instance.id, item.id, { enabled: !item.enabled });
        onNotify(item.enabled ? "计划已暂停" : "计划已启用");
      }
      reload();
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  }

  return <section className="archive-section" aria-labelledby="archive-schedules">
    <header className="archive-section__header">
      <div>
        <h2 id="archive-schedules">自动保存和备份</h2>
        <p className="field-hint">{shutdownOnly
          ? "Folia 1.21.4 #6 不支持定时保存，已有保存计划将跳过。请正常停服并确认保存后再备份。"
          : canSave && canBackup ? "定时保存游戏进度，或为指定世界定期创建备份。"
          : canSave ? "服务器运行时定时保存游戏进度。" : "为指定世界定期创建可恢复备份。"}</p>
      </div>
      <Button variant="primary" disabled={busy || (!canSave && !canBackup)} onClick={() => setEditor("new")}>新建计划</Button>
    </header>
    {error && !deleting ? <ErrorState error={error} compact /> : null}
    {list.status === "loading" && !list.data ? <Spinner label="读取计划" /> : null}
    {list.status === "error" ? <ErrorState error={list.error} onRetry={reload} compact /> : null}
    {list.status === "success" && !list.data?.items.length ? <EmptyState title="暂无定时计划" /> : null}
    {list.data?.items.length ? <div className="archive-history-list">
      {list.data.items.map(item => {
        const blocked = shutdownOnly && item.kind === "save";
        const target = worlds.find(world => world.id === item.snapshotOptions?.worldId);
        const targetLabel = target ? worldOption(target) : item.snapshotOptions?.worldId ? "目标世界当前缺失" : item.snapshotOptions?.worldRelPath ?? "主世界";
        return <article className="archive-record" key={item.id}>
          <div className="archive-record__description">
            <h3>{planName(item.kind)}{item.kind === "snapshot" ? ` · ${targetLabel}` : ""}</h3>
            <p className="archive-record__data"><span>{frequencySummary(item.rrule)}</span><span>{item.timezone}</span>{item.kind === "snapshot" ? <span>{retentionLabel(item.snapshotOptions)}</span> : null}</p>
            <dl className="archive-plan-facts">
              <dt>下次执行</dt><dd>{!item.enabled ? "已暂停" : blocked ? "当前核心不支持，将跳过" : displayTime(item.nextRunAtMs, item.timezone)}</dd>
              <dt>上次结果</dt><dd>{item.lastResult ? `${runLabel(item.lastResult)} · ${displayTime(item.lastRunAtMs, item.timezone)}` : "暂无执行记录"}</dd>
            </dl>
            {item.history?.length ? <details className="archive-details">
              <summary>运行历史</summary>
              <ul>{item.history.map((run, index) => <li key={`${run.atMs}-${index}`}>{displayTime(run.atMs, item.timezone)} · {runLabel(run)}</li>)}</ul>
            </details> : null}
          </div>
          <div className="archive-record__actions">
            {onCleanup && canBackup && item.kind === "snapshot" && item.snapshotOptions?.retention && target ?
              <Button disabled={busy} onClick={() => setCleanup(item)}>按计划预览清理</Button> : null}
            <Button disabled={busy || blocked} onClick={() => setEditor(item)}>编辑计划</Button>
            <Button disabled={busy || (blocked && !item.enabled)} onClick={() => void change(item)}>{item.enabled ? "暂停" : "启用"}</Button>
            <Button variant="ghost" disabled={busy} onClick={() => { setError(null); setDeleting(item); }}>删除计划…</Button>
          </div>
        </article>;
      })}
    </div> : null}
    {cleanup && selectedPolicy && onCleanup ? <ScheduledCleanupDialog
      api={api} instanceId={instance.id} initialWorldId={cleanup.snapshotOptions?.worldId} worlds={worlds}
      preset={{ policy: { ...selectedPolicy, keepLast: selectedPolicy.keepLast ?? 24 }, label: retentionLabel(cleanup.snapshotOptions) }}
      onClose={() => setCleanup(null)} onRefresh={onCleanup} /> : null}
    {editor ? <ScheduleEditor key={editor === "new" ? "new" : editor.id} api={api} instanceId={instance.id}
      item={editor === "new" ? null : editor} canSave={canSave} canBackup={canBackup} canPreview={Boolean(onCleanup)} worlds={worlds}
      onClose={() => setEditor(null)} onSaved={() => { setEditor(null); reload(); onNotify("计划已保存"); }} /> : null}
    {deleting ? <Dialog open title="删除定时计划" description="计划将停止执行。现有备份会继续保留。" destructive
      onClose={() => { if (!busy) setDeleting(null); }}
      footer={<><Button data-cancel="true" onClick={() => setDeleting(null)} disabled={busy}>取消</Button>
        <Button variant="danger" onClick={() => void change(deleting, true)} disabled={busy}>确认删除计划</Button></>}>
      {error ? <ErrorState error={error} compact /> : null}
    </Dialog> : null}
  </section>;
}

function ScheduleEditor({ api, instanceId, item, canSave, canBackup, canPreview, worlds, onClose, onSaved }: {
  api: ApiClient;
  instanceId: string;
  item: ScheduleRecord | null;
  canSave: boolean;
  canBackup: boolean;
  canPreview: boolean;
  worlds: WorldRecord[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const previous = item?.snapshotOptions;
  const oldPolicy = previous?.retention;
  const originalRule = item?.rrule ?? defaultRule;
  const initial = ruleFields(originalRule);
  const [kind, setKind] = useState<ScheduleKind>(item?.kind ?? (canSave ? "save" : "snapshot"));
  const [frequency, setFrequency] = useState<Frequency>(initial.frequency);
  const [interval, setIntervalValue] = useState(initial.interval);
  const [time, setTime] = useState(initial.time);
  const [day, setDay] = useState(initial.day);
  const [rrule, setRrule] = useState(originalRule);
  const [ruleChanged, setRuleChanged] = useState(false);
  const [timezone, setTimezone] = useState(item?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC");
  const [worldId, setWorldId] = useState(previous?.worldId ?? "");
  const [worldChanged, setWorldChanged] = useState(false);
  const [retention, setRetention] = useState<Retention>(oldPolicy?.maxAgeMs != null ? "age" : oldPolicy?.keepLast != null ? "count" : "all");
  const [retentionChanged, setRetentionChanged] = useState(false);
  const [quantity, setQuantity] = useState(String(oldPolicy?.keepLast ?? 10));
  const [age, setAge] = useState(String(oldPolicy?.maxAgeMs != null ? Math.ceil(oldPolicy.maxAgeMs / DAY_MS) : 30));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const target = !item && worlds.length === 1 ? worlds[0]!.id : worldId;
  const needsWorld = kind === "snapshot" && (!item || worldChanged);
  const remainingPolicy = { maxTotalBytes: oldPolicy?.maxTotalBytes, protectIds: oldPolicy?.protectIds };
  const policy = retention === "count" ? { ...remainingPolicy, keepLast: Number(quantity) }
    : retention === "age" ? { ...remainingPolicy, keepLast: 0, maxAgeMs: Number(age) * DAY_MS }
    : null;
  const selectedPolicy = retentionChanged || !item ? policy : oldPolicy;
  const proposed = selectedPolicy ? { ...selectedPolicy, keepLast: selectedPolicy.keepLast ?? 24 } : null;
  const badRule = retention !== "all" && (retention === "count" ? !/^\d+$/.test(quantity) || !Number.isSafeInteger(Number(quantity))
    : !/^\d+$/.test(age) || Number(age) > 36500);
  const invalid = kind === "save" ? !canSave : !canBackup || badRule || (needsWorld && !worlds.some(world => world.id === target));
  const knownWorld = worlds.some(world => world.id === target);
  const clockRule = frequency === "DAILY" || frequency === "WEEKLY";

  async function save() {
    if (invalid || busy) return;
    setBusy(true);
    setError(null);
    try {
      const [hour, minute] = time.split(":").map(Number);
      const clock = clockRule ? `;BYHOUR=${hour};BYMINUTE=${minute}` : "";
      const weekday = frequency === "WEEKLY" ? `;BYDAY=${day}` : "";
      const rule = item && !ruleChanged ? originalRule
        : frequency === "custom" ? rrule : `FREQ=${frequency};INTERVAL=${Number(interval)}${clock}${weekday}`;
      const snapshotOptions = kind === "snapshot" ? {
        ...previous, mode: previous?.mode ?? "auto" as const,
        ...(needsWorld ? { worldId: target, worldRelPath: undefined } : {}),
        retention: selectedPolicy,
      } : undefined;
      if (item) await api.updateSchedule(instanceId, item.id, { rrule: rule, timezone, snapshotOptions });
      else await api.createSchedule(instanceId, { kind, rrule: rule, timezone, enabled: true, snapshotOptions });
      onSaved();
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  }

  return <Dialog open title={item ? "编辑定时计划" : "新建定时计划"} onClose={() => { if (!busy) onClose(); }}>
    <form className="archive-plan-form" onSubmit={event => { event.preventDefault(); void save(); }}>
      <label className="field"><span className="field__label">计划类型</span>
        <select className="field__input" value={kind} disabled={Boolean(item) || busy} onChange={event => setKind(event.target.value as ScheduleKind)}>
          {canSave || item?.kind === "save" ? <option value="save">自动保存</option> : null}
          {canBackup || item?.kind === "snapshot" ? <option value="snapshot">自动备份</option> : null}
        </select>
      </label>
      {kind === "snapshot" ? <label className="field"><span className="field__label">备份世界</span>
        <select className="field__input" value={target} disabled={busy || (!item && worlds.length === 1)} onChange={event => { setWorldId(event.target.value); setWorldChanged(true); }}>
          {!target || item && !previous?.worldId ? <option value="" disabled={!item || worldChanged}>{item ? "原计划使用主世界" : "选择目标世界"}</option> : null}
          {target && !knownWorld ? <option value={target} disabled>当前无法找到原计划的世界</option> : null}
          {worlds.map(world => <option key={world.id} value={world.id}>{worldOption(world)}</option>)}
        </select>
        {!item && worlds.length === 0 ? <span className="field-hint">实例拥有可备份的世界后即可创建计划。</span> : null}
      </label> : null}
      <div className="archive-filters">
        <label className="field"><span className="field__label">频率</span>
          <select className="field__input" value={frequency} disabled={busy} onChange={event => { setFrequency(event.target.value as Frequency); setRuleChanged(true); }}>
            {Object.entries(frequencyLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        {clockRule ? <label className="field"><span className="field__label">执行时间</span>
          <input className="field__input" type="time" required value={time} disabled={busy} onChange={event => { setTime(event.target.value); setRuleChanged(true); }} />
        </label> : null}
        {frequency === "WEEKLY" ? <label className="field"><span className="field__label">星期</span>
          <select className="field__input" value={day} disabled={busy} onChange={event => { setDay(event.target.value as typeof day); setRuleChanged(true); }}>
            {Object.entries(weekdays).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label> : null}
        {frequency === "HOURLY" || frequency === "MINUTELY" ? <label className="field"><span className="field__label">间隔（{frequency === "HOURLY" ? "小时" : "分钟"}）</span>
          <input className="field__input" type="number" min="1" max="365" required value={interval} disabled={busy} onChange={event => { setIntervalValue(event.target.value); setRuleChanged(true); }} />
        </label> : null}
      </div>
      {frequency === "custom" ? <label className="field"><span className="field__label">自定义规则（RRULE）</span>
        <input className="field__input" required value={rrule} disabled={busy} onChange={event => { setRrule(event.target.value); setRuleChanged(true); }} />
      </label> : null}
      {kind === "snapshot" ? <>
        <div className="archive-filters">
          <label className="field"><span className="field__label">保留方式</span>
            <select className="field__input" value={retention} disabled={busy} onChange={event => { setRetention(event.target.value as Retention); setRetentionChanged(true); }}>
              <option value="all">全部保留</option>
              <option value="count">保留最近几份</option>
              <option value="age">保留最近几天</option>
            </select>
          </label>
          {retention === "count" ? <label className="field"><span className="field__label">保留份数</span>
            <input className="field__input" type="number" min="0" required value={quantity} disabled={busy} onChange={event => { setQuantity(event.target.value); setRetentionChanged(true); }} />
          </label> : null}
          {retention === "age" ? <label className="field"><span className="field__label">保留天数</span>
            <input className="field__input" type="number" min="0" max="36500" required value={age} disabled={busy} onChange={event => { setAge(event.target.value); setRetentionChanged(true); }} />
          </label> : null}
        </div>
        <p className="field-hint">清理仅作用于该世界的自动备份，至少保留最近一份。无法在线备份时，本次计划会延期。</p>
        {item && !retentionChanged && oldPolicy ? <p className="field-hint">现有策略 · {retentionLabel(previous)}</p> : null}
        {badRule ? <p className="field-hint" role="alert">份数需为非负整数，天数需为 0 到 36500 之间的整数。</p> : null}
        {canPreview && canBackup && knownWorld && proposed && !badRule ? <ScheduledRulePreview
          key={JSON.stringify([instanceId, target, proposed])} api={api} instanceId={instanceId} worldId={target}
          policy={proposed} disabled={busy} /> : null}
      </> : null}
      <details className="archive-details">
        <summary>时间设置 · {timezone}</summary>
        <div className="archive-filters">
          <label className="field"><span className="field__label">时区</span><input className="field__input" required value={timezone} disabled={busy} onChange={event => setTimezone(event.target.value)} /></label>
          {clockRule ? <label className="field"><span className="field__label">间隔（{frequency === "DAILY" ? "天" : "周"}）</span>
            <input className="field__input" type="number" min="1" max="365" required value={interval} disabled={busy} onChange={event => { setIntervalValue(event.target.value); setRuleChanged(true); }} />
          </label> : null}
        </div>
      </details>
      {error ? <ErrorState error={error} compact /> : null}
      <div className="archive-actions archive-plan-form__actions">
        <Button disabled={busy} onClick={onClose}>取消</Button>
        <Button type="submit" variant="primary" disabled={invalid || busy}>{busy ? "正在保存…" : "保存计划"}</Button>
      </div>
    </form>
  </Dialog>;
}
