import { useEffect, useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import type { InstanceSummary } from "../../api/types";
import { groupCode, type IssuedInvitation, type WatchDuration } from "../../api/watch";
import { pairingAllowed } from "../../api/pairingOrigin";
import { Button } from "../../components/primitives";
import { useVisibleRead } from "../../app/useVisibleRead";
import "./watch-settings.css";

type Props = { api: ApiClient; instances: InstanceSummary[] };
const durations = { 15: "15 分钟", 60: "1 小时", 720: "12 小时" };
const time = (ms: number) => new Date(ms).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });

export function WatchSettings(props: Props) {
  const [open, setOpen] = useState(false);
  return <details className="settings-details watch-settings" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>临时看板 · 管理邀请</summary>
    {open && (pairingAllowed(new URL(location.href)).ok ? <Manage {...props} />
      : <p>请通过受信任的 HTTPS 或本机回环地址管理邀请。</p>)}
  </details>;
}

function Manage({ api, instances }: Props) {
  const [duration, setDuration] = useState<WatchDuration>(15);
  const [selected, setSelected] = useState<string[]>([]);
  const [search, setSearch] = useState("");
  const [issued, setIssued] = useState<IssuedInvitation>();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const changing = useRef(false);
  const [list, refresh] = useVisibleRead(signal => api.listWatchInvitations(signal), [api, revision], {
    interval: state => {
      if (state.error instanceof ApiError && [401, 403].includes(state.error.status)) return undefined;
      return state.data?.items.some(item => item.state === "pending") ? 6000 : 20000;
    },
  });
  const denied = list.error instanceof ApiError && [401, 403].includes(list.error.status);
  const names = new Map(instances.map(item => [item.id, item.name]));
  const ids = selected.filter(id => names.has(id));
  const choices = instances.filter(item => item.name.toLowerCase().includes(search.trim().toLowerCase()));
  const address = location.origin + "/app/#watch";

  useEffect(() => {
    if (!issued) return;
    const current = list.data?.items.find(item => item.id === issued.id);
    if (denied || (list.status === "success" && current?.state !== "pending")) {
      setMessage(denied ? "请检查当前管理员身份。" : current ? "邀请码已兑换。" : "邀请码已失效。");
      setIssued(undefined);
      return;
    }
    const timer = setTimeout(() => {
      setIssued(undefined);
      setMessage("兑换期限已过，请查看邀请列表。");
      refresh();
    }, Math.max(0, issued.expiresAtMs - Date.now()));
    return () => clearTimeout(timer);
  }, [issued, list, refresh, denied]);

  async function copy(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text);
      setMessage("已复制" + label + "。");
    } catch { setMessage("无法访问剪贴板，请手动复制" + label + "。"); }
  }

  async function change(revokeId?: string) {
    if (changing.current || denied || (!revokeId && (!ids.length || ids.length > 12))) return;
    changing.current = true;
    setBusy(true);
    setMessage("");
    try {
      if (revokeId) {
        const result = await api.revokeWatchInvitation(revokeId);
        if (!result.revoked) throw new Error();
        if (issued?.id === revokeId) setIssued(undefined);
        setMessage("已撤销此邀请，访客下次同步时将退出看板。");
      } else {
        const next = await api.createWatchInvitation(ids, duration);
        if (!/^[A-F0-9]{16}$/.test(next.code) || !next.id || !Number.isSafeInteger(next.expiresAtMs) ||
            next.expiresAtMs <= Date.now()) throw new Error();
        setIssued(next);
        setSelected([]);
        setSearch("");
        setMessage("已生成一次性邀请码。离开此处后无法再次查看原码。");
      }
    } catch (error) {
      const status = error instanceof ApiError ? error.status : null;
      if (status === 401 || status === 403) {
        setIssued(undefined);
        setMessage("仅本机管理员可管理邀请，请检查当前身份。");
      } else if (status === 429) setMessage("请求过于频繁，请稍后再试。");
      else setMessage((revokeId ? "撤销" : "签发") + "结果未确认，请先检查邀请列表再决定是否重试。");
    } finally {
      // Invalidate any list request that started before this mutation.
      setRevision(value => value + 1);
      changing.current = false;
      setBusy(false);
    }
  }

  return <section className="watch-manage" aria-label="临时看板">
    <p>访客只能查看所选服务器的名称、版本、运行状态和汇总指标，无法操作服务器或查看玩家姓名、日志。无需分享控制台令牌。</p>
    <div className="watch-url">
      <span>本机查看地址 <code>{address}</code></span>
      <Button onClick={() => void copy(address, "看板地址")}>复制地址</Button>
    </div>
    <p>回环地址仅本机可用。其他设备需通过管理员已配置的受信任 HTTPS 地址或安全隧道访问 <code>/app/#watch</code>。签发邀请不会开启远程访问。</p>
    <fieldset disabled={busy || denied} className="watch-select">
      <legend>选择服务器 · {ids.length} / 12</legend>
      {instances.length > 6 && <input type="search" className="field__input" placeholder="搜索服务器" aria-label="搜索服务器"
        value={search} onChange={event => setSearch(event.target.value)} />}
      <div>
        {choices.map(item => <label key={item.id}>
          <input type="checkbox" checked={ids.includes(item.id)} disabled={ids.length >= 12 && !ids.includes(item.id)}
            onChange={event => setSelected(event.target.checked ? [...ids, item.id] : ids.filter(id => id !== item.id))} />
          <span>{item.name}</span>
        </label>)}
        {!choices.length && <p>{instances.length ? "没有符合条件的服务器。" : "暂无可选服务器。"}</p>}
      </div>
      {search && !!ids.length && <p>已选 {ids.map(id => names.get(id)).join("、")}</p>}
      <div className="watch-issue">
        <label>兑换后可查看
          <select className="field__input" value={duration} onChange={event => setDuration(Number(event.target.value) as WatchDuration)}>
            {Object.entries(durations).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        <Button variant="primary" onClick={() => void change()} disabled={busy || !ids.length}>生成邀请码</Button>
      </div>
    </fieldset>
    {issued && !denied && <div className="watch-issued">
      <div>
        <strong>{groupCode(issued.code)}</strong>
        <p>5 分钟内仅可兑换一次，{time(issued.expiresAtMs)} 前有效。兑换后可查看 {durations[issued.durationMinutes]}。</p>
      </div>
      <Button onClick={() => void copy(groupCode(issued.code), "邀请码")}>复制邀请码</Button>
    </div>}
    {message && <p role="status">{message}</p>}
    <div className="watch-issue">
      <h3>邀请与查看会话</h3>
      <Button variant="ghost" onClick={refresh} disabled={busy || list.status === "loading"}>刷新邀请</Button>
    </div>
    {list.status === "error" ? <p role="alert">{denied ? "仅本机管理员可管理邀请。" : "暂时无法读取邀请，请检查连接后刷新。"}</p>
      : !list.data ? <p>正在读取邀请…</p> : list.data.items.length === 0 ? <p>没有待兑换或正在使用的邀请。</p>
      : <ul>{list.data.items.map(item => <li key={item.id}>
        <div>
          <strong>{item.state === "pending" ? "待兑换" : "查看中"}</strong>
          <span>{item.instanceIds.map(id => names.get(id) ?? "不可用实例").join("、")}</span>
          <p>{durations[item.durationMinutes]} · {time(item.expiresAtMs)} {item.state === "pending" ? "前兑换" : "结束"}</p>
        </div>
        <Button variant="danger" disabled={busy} onClick={() => void change(item.id)}>撤销<span className="sr-only">
          {item.instanceIds.map(id => names.get(id) ?? "不可用实例").join("、")} · {time(item.expiresAtMs)}
        </span></Button>
      </li>)}</ul>}
  </section>;
}
