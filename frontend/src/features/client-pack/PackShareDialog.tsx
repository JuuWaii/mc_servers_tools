import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ApiClient } from "../../api/client";
import { checkClientPack, type ClientPlan } from "../../api/client-pack";
import { ApiError } from "../../api/errors";
import { readIssuedShare, readShares, type IssuedPackShare, type PackShare } from "../../api/pack-share-admin";
import type { InstanceDetail } from "../../api/types";
import { Dialog } from "../../components/dialog";
import { Button, formatBytes } from "../../components/primitives";
import "./pack-share.css";

type Props = {
  api: ApiClient;
  instance: InstanceDetail;
  plan?: ClientPlan;
  planLabel?: string;
  versions?: readonly string[];
  onPlan: (plan?: ClientPlan) => void;
  onClose: () => void;
};
type Action = "list" | "check" | "create" | "revoke";
const clock = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });

// Deliberately static. Neither the current origin nor any metadata from the
// instance or issued code belongs in instructions that can be forwarded.
const directions = [
  "在服主单独提供的可信 HTTPS 站点打开 /app/#get-pack，无需登录管理后台。",
  "粘贴单独收到的领取码，下载 .mrpack。领取码从生成起 15 分钟内可用一次，请勿转发。",
  "用 Prism Launcher 的「添加实例 → 导入」打开文件，按提示下载游戏与模组。游戏地址请另向服主索取。",
].join("\n");

function retryHint(error: ApiError) {
  if (error.code !== "CONFLICT") return;
  if (error.details?.code === "NETWORK") {
    return "清单核对超时或暂时无法核对 Modrinth 记录，未生成领取码。请检查网络后再点「确认生成领取码」。";
  }
  if (error.details?.code === "BUSY") {
    return "已有客户端包正在核对，未生成领取码。请稍后再点「确认生成领取码」。";
  }
}

function problem(action: Action, error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 401 || error.status === 403) return "无法管理分享，请使用本机管理员会话。";
    if (error.status === 404) return action === "revoke" ? "该分享已不可用，请刷新列表。" : "请确认实例仍存在，并检查后台是否支持分享。";
    if (error.status === 413) return "客户端包超过 4 MiB，请改用下载客户端包。";
    if (error.status === 429 || error.status === 503) return "后台繁忙或已达分享上限。请稍后刷新，或撤销不再使用的分享。";
  }
  if (action === "check") return "清单核对失败，请检查实例配置和模组来源后重试。";
  if (action === "list") return "无法确认有效分享，请检查连接后刷新列表。";
  return "未能确认操作结果。请先刷新列表，核对并撤销不需要的分享。";
}

type CopyLabel = "领取码" | "领取说明";

function Copy({ text, label, last, onCopy }: {
  text: string; label: CopyLabel; last?: CopyLabel; onCopy: (label: CopyLabel) => void;
}) {
  const [state, setState] = useState<"pending" | "ok" | "manual">();
  const manual = useRef<HTMLPreElement>(null);
  function select() {
    if (manual.current) window.getSelection()?.selectAllChildren(manual.current);
  }
  useEffect(() => {
    if (state === "manual" && last === label) {
      manual.current?.focus();
      select();
    }
  }, [state, last, label]);
  async function copy() {
    onCopy(label);
    setState("pending");
    try {
      await navigator.clipboard.writeText(text);
      setState("ok");
    } catch {
      setState("manual");
    }
  }
  return <div className="pack-share__copy">
    {label === "领取码" && <pre ref={manual} className="pack-share__code" tabIndex={0} onFocus={select} onClick={select}>{text}</pre>}
    <Button disabled={state === "pending"} onClick={() => void copy()}>复制{label}</Button>
    {last === label && state === "ok" && <span role="status">已复制{label}</span>}
    {last === label && state === "manual" && <>
      <span role="status">剪贴板不可用，请手动复制{label}。</span>
      {label === "领取说明" && <pre ref={manual} tabIndex={0} onFocus={select} onClick={select}>{text}</pre>}
    </>}
  </div>;
}

export function PackShareDialog({ api, instance, plan, planLabel, versions, onPlan, onClose }: Props) {
  const [items, setItems] = useState<PackShare[]>([]);
  const [issued, setIssued] = useState<IssuedPackShare>();
  const [lastCopy, setLastCopy] = useState<CopyLabel>();
  const [target, setTarget] = useState<string>();
  const [busy, setBusy] = useState<Action>();
  const [ready, setReady] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const request = useRef<AbortController | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const refresh = useRef<HTMLButtonElement>(null);

  function forget(id: string) {
    setItems(rows => rows.filter(row => row.id !== id));
    setIssued(current => current?.item.id === id ? undefined : current);
    setTarget(current => current === id ? undefined : current);
  }

  async function run(action: Action, id?: string) {
    if (request.current || (action === "create" && (!ready || !plan || issued)) ||
        (action === "revoke" && (!id || id !== target))) return;
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setBusy(action);
    setNotice("");
    setError("");
    try {
      if (action === "list") {
        const result = await api.listPackShares(instance.id, signal);
        if (signal.aborted) return;
        const rows = readShares(result.items);
        setItems(rows);
        if (issued && !rows.some(row => row.id === issued.item.id)) setNotice("该领取码已不在有效列表中。");
        setReady(true);
        setTarget(current => rows.some(row => row.id === current) ? current : undefined);
        setIssued(current => current && rows.some(row => row.id === current.item.id && row.sha256 === current.item.sha256 &&
          row.versionId === current.item.versionId && row.expiresAtMs === current.item.expiresAtMs) ? current : undefined);
      } else if (action === "check") {
        const checked = await checkClientPack(instance, signal, versions);
        if (!signal.aborted) onPlan(checked);
      } else if (action === "create" && plan) {
        const result = await api.createPackShare(instance.id, plan.versionId, signal, versions);
        if (signal.aborted) return;
        const share = readIssuedShare(result, plan.versionId);
        setIssued(share);
        setItems(rows => [share.item, ...rows.filter(row => row.id !== share.item.id)]);
        setTarget(undefined);
      } else if (action === "revoke" && id) {
        const result = await api.revokePackShare(instance.id, id, signal);
        if (signal.aborted) return;
        if (result?.revoked !== true) throw new Error();
        forget(id);
        setNotice("已撤销领取码。");
        requestAnimationFrame(() => {
          if (document.activeElement === document.body) refresh.current?.focus();
        });
      }
    } catch (caught) {
      if (signal.aborted) return;
      if (action === "create" && caught instanceof ApiError && caught.status === 409) {
        const hint = retryHint(caught);
        setError(hint ?? "客户端包已变化或无法核验，请重新核对清单后再生成。");
        if (!hint) onPlan(undefined);
        return;
      }
      setError(problem(action, caught));
      if (action !== "check") {
        setReady(false);
        setIssued(undefined);
        setTarget(undefined);
        setItems([]);
      }
    } finally {
      if (request.current === controller) {
        request.current = null;
        setBusy(undefined);
      }
    }
  }

  useLayoutEffect(() => {
    void run("list");
    const clear = () => setIssued(undefined);
    window.addEventListener("pagehide", clear);
    return () => {
      window.removeEventListener("pagehide", clear);
      request.current?.abort();
      request.current = null;
    };
  }, []);

  useEffect(() => {
    if (issued) heading.current?.focus();
  }, [issued]);

  useEffect(() => {
    if (!items.length) return;
    const nearest = Math.min(...items.map(item => item.expiresAtMs));
    const expire = () => {
      const now = Date.now();
      for (const item of items) if (item.expiresAtMs <= now) {
        forget(item.id);
        if (item.id === issued?.item.id) setNotice("刚生成的领取码已过期。");
      }
    };
    const visibility = () => {
      if (!document.hidden) { expire(); void run("list"); }
    };
    const timer = window.setTimeout(expire, Math.max(0, nearest - Date.now()));
    document.addEventListener("visibilitychange", visibility);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [items, issued]);

  return createPortal(<Dialog open title="分享给玩家" onClose={onClose}
    description="一份客户端包供一人领取，15 分钟内有效一次。后台重启后失效。"
    footer={<Button onClick={onClose}>关闭</Button>}>
    <div className="pack-share">
      {(busy === "create" || busy === "revoke") && <p role="status">正在处理。若现在关闭，请重新打开列表核对结果。</p>}
      {issued ? <div className="pack-share__snapshot" key={issued.item.id}>
        <h3 tabIndex={-1} ref={heading}>领取码已生成 · {clock.format(issued.item.expiresAtMs)} 到期</h3>
        <Copy text={issued.code} label="领取码" last={lastCopy} onCopy={setLastCopy} />
        <p>请私下发给一位朋友。关闭或清除后无法再查看此码，已发出的码仍然有效。</p>
        <button type="button" className="linkish" onClick={() => { setIssued(undefined); setNotice("已清除显示，分享仍有效。"); }}>清除显示</button>
      </div> : <div className="pack-share__snapshot">
        {plan ? <>
          <h3>{planLabel ?? "Minecraft " + plan.dependencies.minecraft} · {plan.mods.length} 个客户端模组</h3>
          <p>已核对版本 <code>{plan.versionId.slice(0, 12)}</code> · 已排除 {plan.excluded} 项</p>
          {versions && <p>将重新核对 {versions.length} 个补充版本编号。玩家只会取得这份清单，旧包和多余的编号不会分享。</p>}
          {plan.configuredOnly && <p>按实例配置生成，开服前请确认实际版本。</p>}
          <p>确认后将保留此版本的 .mrpack 快照。实例更新不会替换旧分享，也不会自动发送给朋友。</p>
          {items.length >= 8 && <p>分享已达上限。请等待领取或到期，或先撤销一份分享。</p>}
          <Button variant="primary" disabled={!ready || !!busy || !!target || items.length >= 8}
            onClick={() => void run("create")}>{busy === "create" ? "正在核验并生成…" : "确认生成领取码"}</Button>
        </> : <>
          <h3>先核对客户端清单</h3>
          {versions && <p>继续使用刚才的 {versions.length} 个补充版本编号。要更换来源，请先关闭分享窗口。</p>}
          <p>核对版本与公开模组来源时可能连接 Modrinth。核对完成后由你确认是否分享。</p>
          <Button disabled={!ready || !!busy} onClick={() => void run("check")}>{busy === "check" ? "正在核对…" : "核对清单"}</Button>
        </>}
      </div>}
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      <div className="pack-share__guide">
        <p>请另行提供可信 HTTPS 入口和领取页路径 <code>/app/#get-pack</code>。方屿不会开启公网访问。说明不含领取码或管理地址。</p>
        <Copy text={directions} label="领取说明" last={lastCopy} onCopy={setLastCopy} />
      </div>
      <section aria-label="未领取的分享">
        <div className="pack-share__line">
          <h3>未领取的分享{ready && " · " + items.length}</h3>
          <button ref={refresh} type="button" className="btn btn--ghost" disabled={!!busy} onClick={() => void run("list")}>
            {busy === "list" ? "正在刷新…" : "刷新列表"}
          </button>
        </div>
        <p>仅显示此实例。所有实例合计最多 8 份、8 MiB，每份最多 4 MiB。</p>
        {ready && !items.length && <p>暂无有效分享。</p>}
        {items.map(item => <div className="pack-share__line pack-share__item" key={item.id}>
          <div>
            <strong>{clock.format(item.createdAtMs)} 生成 · {clock.format(item.expiresAtMs)} 到期</strong>
            <p>{issued?.item.id === item.id ? "本次生成" : plan && plan.versionId !== item.versionId ? "其他版本" : "快照"} · <code>{item.versionId.slice(0, 12)}</code> · {formatBytes(item.size)}</p>
            <details><summary>文件校验值</summary><code>SHA-256 {item.sha256}</code></details>
          </div>
          {target === item.id ? <div className="pack-share__line">
            <button type="button" className="btn btn--secondary" autoFocus disabled={!!busy} onClick={() => setTarget(undefined)}>返回</button>
            <Button disabled={!!busy} variant="danger" onClick={() => void run("revoke", item.id)}>
              {busy === "revoke" ? "撤销中…" : "确认撤销"}
            </Button>
          </div> : <Button disabled={!!busy} onClick={() => setTarget(item.id)}>撤销</Button>}
        </div>)}
      </section>
    </div>
  </Dialog>, document.body);
}
