import { useEffect, useId, useRef, useState } from "react";
import { IconChevronRight, IconClock } from "../../components/icons";
import { Button } from "../../components/primitives";
import type { DailyLimit, TransferList } from "./types";
import { customRate, rate } from "./transferLimit";
import "./daily-limit.css";

type Draft = { original: DailyLimit | null; start: string; end: string; amount: string; unit: string };
type Props = {
  data: TransferList;
  disabled: boolean;
  save: (next: DailyLimit | null) => Promise<boolean>;
};

function draft(current: DailyLimit | null): Draft {
  const limit = current?.limitKiBps ?? 2048;
  const inMiB = !(limit % 1024);
  return {
    original: current,
    start: current?.start ?? "18:00", end: current?.end ?? "23:00",
    amount: String(inMiB ? limit / 1024 : limit), unit: inMiB ? "MiB/s" : "KiB/s",
  };
}

function same(a: DailyLimit | null, b: DailyLimit | null) {
  return a?.start === b?.start && a?.end === b?.end && a?.limitKiBps === b?.limitKiBps;
}

const time = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const minutes = (clock: string) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(-2));

function Timeline({ start, end, now }: { start: string; end: string; now?: string }) {
  const a = minutes(start), b = minutes(end);
  const ranges = a < b ? [[a, b] as const] : [[0, b] as const, [a, 1440] as const];
  return <div className="daily-limit__timeline" aria-hidden="true">
    <svg viewBox="0 0 1440 16" preserveAspectRatio="none">
      <rect width={1440} y={4} height={8} rx={4} className="daily-limit__base" />
      {ranges.map(([x, y]) => <rect key={x} x={x} y={4} width={y - x} height={8} rx={3} fill="currentColor" />)}
      {now && time.test(now) && <rect className="daily-limit__now" x={Math.max(0, Math.min(1436, minutes(now) - 2))}
        width={4} height={16} rx={1} />}
    </svg>
    <div>{["0", "6", "12", "18", "24"].map(h => <span key={h}>{h}</span>)}</div>
  </div>;
}

export function DailyLimitSettings({ data, disabled, save }: Props) {
  const { dailyLimit, serverTime, serverTimeZone } = data;
  const [edit, setEdit] = useState<Draft>();
  const toggle = useRef<HTMLButtonElement>(null);
  const focus = useRef(false);
  const region = useId();
  const hint = useId();
  useEffect(() => {
    if (focus.current && !edit && !disabled) {
      focus.current = false;
      toggle.current?.focus();
    }
  }, [disabled, edit]);
  if (dailyLimit === undefined || !data.canConfigure || !data.resumable) return null;

  function close() {
    focus.current = true;
    setEdit(undefined);
  }

  function apply(next: DailyLimit | null) {
    if (disabled || changed) return;
    void save(next).then(ok => { if (ok) close(); });
  }

  const changed = edit && !same(edit.original, dailyLimit);
  const value = edit && customRate(edit.amount, edit.unit);
  const validTime = edit && time.test(edit.start) && time.test(edit.end);
  const invalid = !edit || !validTime || edit.start === edit.end;
  const overnight = edit && !invalid && edit.start > edit.end;
  const state = !dailyLimit ? "关闭" : data.dailyLimitActive ? "时段内" : "已设定";
  const summary = !dailyLimit ? "设置时段" :
    dailyLimit.start + "–" + (dailyLimit.start > dailyLimit.end ? "次日 " : "") + dailyLimit.end + " · " + rate(dailyLimit.limitKiBps);
  const description = !validTime ? "请填写开始和结束时间。" : invalid ? "开始和结束时间不能相同。"
    : !value ? "请输入 1 KiB/s 至 1024 MiB/s，换算后须为整数 KiB/s。"
    : "每天 " + edit.start + " 至" + (overnight ? "次日 " : " ") + edit.end + "，所有受管下载合计最多 " + rate(value) + "。";

  return <>
    <button type="button" className={"daily-limit__toggle" + (data.dailyLimitActive ? " is-active" : "")}
      aria-expanded={!!edit} aria-controls={edit ? region : undefined} aria-label={"时段限速 · " + state}
      title={summary} disabled={disabled} ref={toggle}
      onClick={() => edit ? close() : setEdit(draft(dailyLimit))}>
      <IconClock /><span>时段限速</span>
      <span className="daily-limit__saved">{dailyLimit ? summary : "关闭"}</span>
      <IconChevronRight size={13} />
    </button>
    {edit && <form className="daily-limit" id={region} aria-label="每日限速时段"
      onSubmit={event => {
        event.preventDefault();
        if (!invalid && value) apply({ start: edit.start, end: edit.end, limitKiBps: value });
      }} onKeyDown={event => {
        if (event.key === "Escape" && !disabled && !event.nativeEvent.isComposing) {
          event.preventDefault();
          close();
        }
      }}>
      <header>
        <b>每日限速时段</b>
        <span>按服务器时间执行{serverTime && time.test(serverTime) && " · 现在 " + serverTime}
          {serverTimeZone && " · " + serverTimeZone}</span>
      </header>
      <div className="daily-limit__row">
        <label>开始
          <input type="time" required step={60} autoFocus disabled={disabled}
            value={edit.start} onChange={e => setEdit({ ...edit, start: e.target.value })} aria-describedby={hint} />
        </label>
        <label>结束
          <input type="time" required step={60} disabled={disabled} value={edit.end}
            onChange={e => setEdit({ ...edit, end: e.target.value })} aria-invalid={!!invalid}
            aria-describedby={hint} />
        </label>
        <label>合计上限
          <input type="text" inputMode="decimal" maxLength={18} value={edit.amount} disabled={disabled}
            onChange={e => setEdit({ ...edit, amount: e.target.value })} aria-invalid={!value} aria-describedby={hint} />
        </label>
        <select value={edit.unit} aria-label="时段限速单位" disabled={disabled}
          onChange={e => setEdit({ ...edit, unit: e.target.value })}>
          <option>MiB/s</option><option>KiB/s</option>
        </select>
      </div>
      {!invalid && <Timeline start={edit.start} end={edit.end} now={serverTime} />}
      <p id={hint} role={invalid || !value ? "alert" : undefined}>{description}
        {!invalid && value && " 与其他限速重叠时，取最低上限。"}</p>
      {changed && <p role="alert">其他会话刚刚更改了时段，请读取新设置再修改。</p>}
      <div className="daily-limit__actions">
        {changed ? <Button disabled={disabled} onClick={() => setEdit(draft(dailyLimit))}>读取新设置</Button>
          : <Button type="submit" disabled={disabled || !!invalid || !value} variant="primary">保存时段</Button>}
        <Button disabled={disabled} onClick={close}>取消</Button>
        {dailyLimit && !changed && <Button variant="ghost" disabled={disabled} onClick={() => apply(null)}>关闭时段限速</Button>}
      </div>
    </form>}
  </>;
}
