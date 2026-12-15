import { useEffect, useId, useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import type { AsyncState } from "../../app/hooks";
import { rate } from "./transferLimit";
import { transferTitle } from "./transferSummary";
import type { Transfer, TransferList } from "./types";
import "./bandwidth-share.css";

const eligible = new Set(["core.install", "core.library.download", "core.fabric.prepare", "core.installer.download",
  "runtime.provision", "runtime.library.install"]);

type Candidate = Transfer & { bandwidthPreference: { revision: number; preferred: boolean } };

function offered(item: Transfer): item is Candidate {
  const offer = item.bandwidthPreference;
  return item.state === "downloading" && item.pausable && eligible.has(item.kind) &&
    !item.files && !item.pack && !item.libraries && Number.isSafeInteger(item.connections) && item.connections > 0 &&
    !!offer && Number.isSafeInteger(offer.revision) && offer.revision > 0 && typeof offer.preferred === "boolean";
}

function label(item: Transfer) {
  return [item.instanceName, item.label || transferTitle(item)].filter(Boolean).join(" · ");
}

export function BandwidthShare({ items, api, reload, snapshot }: {
  items: Transfer[]; api: ApiClient; reload: () => void; snapshot: AsyncState<TransferList>;
}) {
  const data = snapshot.data;
  const limit = data?.effectiveLimitKiBps;
  const active = items.filter(item => item.state === "downloading" && item.connections > 0);
  const options = active.filter(offered);
  const selected = options.filter(item => item.bandwidthPreference.preferred);
  if (data?.canConfigure !== true || data.canControlQueue === false || !limit || !Number.isSafeInteger(limit) || limit < 1 ||
      !options.length || new Set(options.map(item => item.id)).size !== options.length ||
      selected.length > 1 || (!selected.length && active.length < 2)) return null;
  return <Choices options={options} current={selected[0]} api={api} reload={reload} limit={limit} snapshot={snapshot} />;
}

// Only an authoritative queue refresh may change the selected file. A
// response lost after the server made the change must not trigger a replay.
function Choices({ options, current, api, reload, limit, snapshot }: {
  options: Candidate[]; current?: Candidate; api: ApiClient;
  reload: () => void; limit: number; snapshot: AsyncState<TransferList>;
}) {
  const help = useId();
  const [message, setMessage] = useState("");
  const [pending, setPending] = useState(false);
  const writing = useRef(false);
  useEffect(() => {
    if (snapshot.status === "success" && !writing.current) setPending(false);
  }, [snapshot]);
  useEffect(() => {
    if (!message) return;
    const timer = window.setTimeout(() => setMessage(""), 8000);
    return () => window.clearTimeout(timer);
  }, [message]);

  // Background refreshes happen every second. Leave keyboard focus on the
  // last valid choice while they run. A stale revision is rejected server-side.
  const disabled = pending || !snapshot.data || snapshot.status === "error";
  async function choose(item: Candidate, preferred: boolean) {
    if (writing.current || disabled || item.bandwidthPreference.preferred === preferred) return;
    writing.current = true;
    setPending(true);
    setMessage("");
    try {
      const result = await api.setBandwidthPriority(item.id, item.bandwidthPreference.revision, preferred);
      if (result?.ok !== true) throw new Error();
    } catch (error) {
      const status = error instanceof ApiError ? error.status : null;
      setMessage(status === 409 || status === 404 ? "任务或限速已变化，请查看最新分配。" :
        status === 401 || status === 403 ? "仅本机管理员可以调整带宽分配。" :
        "没能确认调整结果，正在重新读取当前分配。");
    } finally {
      writing.current = false;
      reload();
    }
  }
  return <div className="bandwidth-share" role="group" aria-label="优先分配带宽" aria-describedby={help}>
    <div className="bandwidth-share__heading">
      <strong>优先分配带宽</strong>
      <span>总上限 {rate(limit)}</span>
    </div>
    <div className="bandwidth-share__choices">
      <button type="button" disabled={disabled} aria-pressed={!current}
        onClick={() => { if (current) void choose(current, false); }}>默认均分</button>
      {options.map(item => {
        const name = label(item);
        const duplicate = options.some(row => row !== item && label(row) === name);
        return <button key={item.id} type="button" disabled={disabled} aria-pressed={item === current}
          onClick={() => void choose(item, true)}>{name}{duplicate && " · " + item.id.slice(-8)}</button>;
      })}
    </div>
    <small id={help}>带宽紧张时，所选文件分 3 份，其他各分 1 份。暂停、结束或解除限速后恢复均分。</small>
    {message && <span role="status">{message}</span>}
  </div>;
}
