import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import { routeToHash } from "../../app/router";
import { RepeatDownload, repeatSelection } from "./RepeatDownload";
import { Dialog } from "../../components/dialog";
import { IconClock, IconRefresh } from "../../components/icons";
import { Button, Spinner } from "../../components/primitives";
import { results, TransferHistory } from "./TransferHistory";
import { elapsed, measured, size, transferContext, transferHint, transferTitle } from "./transferSummary";
import type { SavedTransfer, SavedTransferList } from "./types";
import "./saved-transfers.css";

type Change = "enable" | "disable" | "clear";
type Action = Change | "read";
const when = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "medium", hour12: false });

function checked(data: SavedTransferList) {
  if (typeof data.enabled !== "boolean" || !Array.isArray(data.items) || data.items.length > 50 ||
      (!data.enabled && data.items.length) || !data.items.every(item =>
        typeof item.id === "string" && typeof item.kind === "string" && Object.hasOwn(results, item.state) &&
        (item.label == null || typeof item.label === "string") &&
        (item.instanceName === null || typeof item.instanceName === "string") &&
        measured(item.updatedAtMs) && Number.isFinite(new Date(item.updatedAtMs).getTime()))) throw new Error();
  return data;
}

type Choice = NonNullable<SavedTransfer["selection"]>;
function SavedRow({ item, active, onReview }: { item: SavedTransfer; active: boolean; onReview: (choice: Choice) => void }) {
  const titleId = useId();
  const selection = repeatSelection(item);
  const java = item.kind === "runtime.library.install";
  const destination = item.instanceId
    ? routeToHash({ kind: "instance", id: item.instanceId, tab: "overview" })
    : java || item.kind === "core.library.download"
      ? routeToHash({ kind: "library", section: java ? "runtimes" : "cores" }) : undefined;
  const { receivedBytes, elapsedMs, resumedBytes, updatedAtMs } = item;
  const name = transferTitle(item);
  const hint = transferHint(item, true);
  return <article className="transfer-row saved-transfer" data-state={item.state}>
    <div className="transfer-name">
      <h3 id={titleId}>{item.label || name}</h3>
      <span>{destination ? <a href={destination}>{item.instanceName || (java ? "Java 运行时" : "核心库")}</a>
        : transferContext(item)}{item.label && " · " + name}</span>
    </div>
    <div className="transfer-meter">
      <div className="transfer-line">
        <strong>{results[item.state]}</strong>
        {hint && <span>{hint}</span>}
      </div>
      <time dateTime={new Date(updatedAtMs).toISOString()}>结束于 {when.format(updatedAtMs)}</time>
      {selection && (active ? <span>同类下载正在进行</span> :
        <button className="transfer-inspect" type="button" aria-haspopup="dialog" aria-describedby={titleId}
          onClick={e => { e.currentTarget.focus(); onReview(selection); }}>再次下载…</button>)}
    </div>
    <div className="transfer-receipt">
      {measured(receivedBytes) && <span title={receivedBytes + " B"}>本次接收 <b>{size(receivedBytes)}</b></span>}
      {measured(elapsedMs) && <span title={elapsedMs + " ms"}>总耗时 <b>{elapsed(elapsedMs)}</b></span>}
      {measured(resumedBytes) && resumedBytes > 0 && <span>最近一次续传时已有 {size(resumedBytes)}</span>}
    </div>
  </article>;
}

function failure(action: Action, error: unknown) {
  if (error instanceof ApiError && [401, 403].includes(error.status)) return "请在本机用管理员身份查看下载记录。";
  return action === "read" ? "无法读取已保存的记录，请检查连接后重试。" :
    "未能确认设置是否生效，请刷新记录核对结果。";
}

// Opening the archive is an explicit local read. Queue polling never fetches
// these rows. A mutation returns its own snapshot and is never replayed.
export function SavedTransfers({ client, children, activeKinds, reload }: {
  client: ApiClient; children: ReactNode; activeKinds: string[]; reload: () => void;
}) {
  const [choice, setChoice] = useState<Choice>();
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<SavedTransferList>();
  const [busy, setBusy] = useState<Action>();
  const [confirm, setConfirm] = useState<"clear" | "disable">();
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const request = useRef<AbortController | null>(null);
  const toggle = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    function hide() {
      if (document.hidden) setConfirm(undefined);
    }
    document.addEventListener("visibilitychange", hide);
    return () => {
      request.current?.abort();
      document.removeEventListener("visibilitychange", hide);
    };
  }, [client]);

  useLayoutEffect(() => {
    if (open && !busy && !document.hidden && document.activeElement === document.body) {
      toggle.current?.focus({ preventScroll: true });
    }
  }, [busy, open]);

  async function run(action: Action) {
    if (document.hidden || request.current) return;
    const current = new AbortController();
    request.current = current;
    setConfirm(undefined);
    setError("");
    setNote("");
    setBusy(action);
    try {
      const snapshot = action === "read" ? await client.getTransferHistory(current.signal)
        : action === "clear" ? await client.clearTransferHistory(current.signal)
        : await client.setTransferHistory(action === "enable", current.signal);
      if (current.signal.aborted) return;
      setData(checked(snapshot));
      if (action === "clear") setNote("清空完成。下载文件和断点均已保留。");
    } catch (reason) {
      if (current.signal.aborted) return;
      setData(undefined);
      setError(failure(action, reason));
    } finally {
      if (!current.signal.aborted) {
        request.current = null;
        setBusy(undefined);
      }
    }
  }

  function choose(saved: boolean) {
    if (open === saved || (busy && busy !== "read")) return;
    setOpen(saved);
    if (saved) void run("read");
    else {
      request.current?.abort();
      request.current = null;
      setBusy(undefined);
      setConfirm(undefined);
      setData(undefined);
    }
  }

  const disabled = Boolean(busy || confirm || choice);
  return <section className="saved-transfers" aria-label="下载记录">
    <div className="saved-transfers__bar">
      <div className="saved-transfers__switch" role="group" aria-label="记录范围">
        <button type="button" aria-pressed={!open} disabled={!!busy && busy !== "read"} onClick={() => choose(false)}>本次运行</button>
        <button type="button" ref={toggle} aria-pressed={open} onClick={() => choose(true)}>
          <IconClock size={15} />保存的记录
        </button>
      </div>
      {open && <div className="saved-transfers__actions">
        <button type="button" className="btn btn--ghost" disabled={disabled} onClick={() => void run("read")}>
          <IconRefresh size={15} />刷新记录
        </button>
        {data?.enabled && <>
          <Button variant="ghost" disabled={disabled} onClick={() => setConfirm("disable")}>停止保存</Button>
          {data.items.length > 0 && <Button disabled={disabled} onClick={() => setConfirm("clear")}>清空记录</Button>}
        </>}
      </div>}
    </div>
    {!open ? children || <p>本次后台启动后还没有结束的下载。</p> : <>
      {busy && <Spinner label={busy === "read" ? "正在读取记录" : "正在更新记录"} />}
      {error && <p role="alert">{error}</p>}
      {note && <p role="status">{note}</p>}
      {data && !data.enabled && <div className="saved-transfers__start">
        <div>
          <h2>重启后台后也能查看下载结果</h2>
          <p>开启后，方屿会在本机保存接下来结束的最近 50 条下载记录，包括任务类型、版本、结果和流量。仅本机管理员可查看。</p>
        </div>
        <Button variant="primary" disabled={disabled} onClick={() => void run("enable")}>开启保存</Button>
      </div>}
      {data?.enabled && <>
        <p>最多保留 50 条。要核对当前文件，请点资源库或实例名称。</p>
        {data.items.length ? <TransferHistory saved history={data.items} renderRow={item =>
          <SavedRow key={item.id} item={item} active={activeKinds.includes(item.kind)} onReview={setChoice} />} />
          : <p role="status">已开启保存。下载结束后，点「刷新记录」查看。</p>}
      </>}
      {choice && <RepeatDownload client={client} selection={choice} onClose={() => setChoice(undefined)}
        onResult={({ message, error }) => {
          setChoice(undefined);
          setError(error ? message : "");
          setNote(error ? "" : message);
          reload();
        }} />}
      {confirm && <Dialog open destructive title={confirm === "disable" ? "停止保存并清空记录？" : "清空所有已保存的记录？"}
        description={confirm === "disable" ? "以后的下载将只显示在「本次运行」中。" : "包括筛选后隐藏的记录。以后的下载仍会保存。"}
        onClose={() => setConfirm(undefined)} footer={<>
          <Button data-cancel="true" onClick={() => setConfirm(undefined)}>取消</Button>
          <Button variant="danger" onClick={() => void run(confirm)}>{confirm === "disable" ? "停止并清空" : "确认清空"}</Button>
        </>}>
        <p>清空后无法找回这些记录。当前队列、已下载的文件和断点都不受影响。</p>
      </Dialog>}
    </>}
  </section>;
}
