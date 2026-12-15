import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { checkClientPack, MissingModSource, saveClientKit, saveClientPack, type ClientPlan, type ClientSaveStage } from "../../api/client-pack";
import type { ApiClient } from "../../api/client";
import { deferredPanel } from "../../app/deferredPanel";
import type { InstanceDetail } from "../../api/types";
import { IconArchive, IconDownload, IconShield } from "../../components/icons";
import { formatBytes } from "../../components/primitives";
import { PlayerReport } from "./PlayerReport";
import { PackComparison } from "./PackComparison";
import "./client-pack.css";

const ShareDialog = deferredPanel(() => import("./PackShareDialog").then(module => module.PackShareDialog));
const ReferenceVersions = deferredPanel(() => import("./ReferenceVersions").then(module => module.ReferenceVersions));
type Props = { instance: InstanceDetail; shareApi?: ApiClient; discoveryApi?: ApiClient; kit?: boolean; kitMods?: boolean; reference?: boolean; referenceShare?: boolean };
const loaders: Record<string, string> = { "fabric-loader": "Fabric", forge: "Forge", neoforge: "NeoForge" };
const exclusionReasons = {
  modrinth: "Modrinth 明确标注不支持客户端",
  fabric: "Fabric 文件声明仅限服务端",
  pack: "原包标注不支持客户端",
};
type Action = "download" | "kit" | "check" | "copy";
type Stage = ClientSaveStage | "checking" | "copying";
type Task = { controller: AbortController; stage: Stage };

const stages = {
  checking: "正在核对客户端清单",
  receiving: "正在获取客户端包",
  verifying: "正在校验文件完整性",
  native: "正在通过 macOS 保存客户端包",
  copying: "正在复制安装指引",
};
const steps = [
  "在 Prism Launcher 选择「添加实例 → 导入」，打开收到的 .mrpack 文件。",
  "按提示下载游戏和所需模组，用拥有 Minecraft Java 版的账号启动导入的实例。",
  "进入「多人游戏 → 添加服务器」，填写服主单独提供的游戏地址。请勿使用管理页面的网址。",
];

function summary(plan: ClientPlan) {
  const deps = plan.dependencies;
  const key = Object.keys(loaders).find(name => deps[name]);
  return "Minecraft " + deps.minecraft + " · " + (key ? loaders[key] + " " + deps[key] : "原版");
}

function guide(version: string, plan?: ClientPlan) {
  return [plan ? summary(plan) : "Minecraft " + version + " · 原版",
    ...steps.map((step, index) => (index + 1) + ". " + step),
    ...(plan?.configuredOnly ? ["按实例配置生成，开服前请确认版本。"] : []),
    ...(plan?.mods ?? []).map(m => (m.client === "required" ? "必需" : "可选") + " · " + m.title + " " + (m.number ?? "") + " (" + m.version + ")"),
    "仅含版本和公开模组清单。若整合包需要专用配置，请联系作者。"].join("\n");
}

function Progress({ stage, cancel, plain, kit }: { stage: Stage; kit: boolean; cancel: () => void; plain: boolean }) {
  const [slow, setSlow] = useState(false);
  const cancellable = stage === "checking" || stage === "receiving" || stage === "verifying";
  useEffect(() => {
    setSlow(false);
    if (stage !== "checking" && stage !== "receiving") return;
    const timer = setTimeout(() => setSlow(true), 8000);
    return () => clearTimeout(timer);
  }, [stage]);
  const hint = stage === "native" ? "请选择保存位置。要取消，请使用系统保存窗口中的「取消」。"
    : stage === "checking" && !plain ? "正在核对版本、加载器和公开模组来源，可能需要连接 Modrinth。"
    : stage === "receiving" ? "服务端会重新核验文件，校验通过后交给浏览器下载。" : "";
  return <div className="client-pack__feedback">
    <div aria-live="polite">
      <strong>{kit ? stages[stage].replace("客户端包", "玩家套件") : stages[stage]}…</strong>
      {hint && <p>{hint}</p>}
      {slow && <p>仍在等待响应，尚未保存文件。可以继续等待，或中止后检查网络再试。</p>}
    </div>
    {cancellable && <button type="button" onClick={cancel}>{stage === "checking" ? "中止核对" : "中止下载"}</button>}
  </div>;
}

// Keep long inventories out of the way of the two sharing workflows.
function Inventory<T extends { version: string }>({ label, items, render }: {
  label: string; items: T[]; render: (item: T) => ReactNode;
}) {
  const [page, setPage] = useState(0);
  const size = 8;
  const count = Math.ceil(items.length / size);
  const list = <ul aria-label={label}>
    {items.slice(page * size, (page + 1) * size).map(item => <li key={item.version}>{render(item)}</li>)}
  </ul>;
  if (count <= 1) return list;
  return <details className="client-pack__inventory">
    <summary>{label} · {items.length} 项</summary>
    {list}
    <nav aria-label={label + "分页"}>
      <button type="button" disabled={!page} onClick={() => setPage(page - 1)}>上一页</button>
      <span aria-live="polite">第 {page + 1} / {count} 页</span>
      <button type="button" disabled={page + 1 === count} onClick={() => setPage(page + 1)}>下一页</button>
    </nav>
  </details>;
}

export function ClientPack(props: Props) {
  const { instance, reference, referenceShare } = props;
  const key = [instance.id, instance.mcVersion, instance.core.type, instance.core.version, instance.core.loader, instance.core.loaderVersion].join("/");
  return <ClientTools key={key + String(!!reference) + String(!!referenceShare) + String(!!props.discoveryApi) + String(!!props.kit && !!props.kitMods)} {...props} />;
}

function ClientTools({ instance, shareApi, discoveryApi, kit, kitMods, reference, referenceShare }: Props) {
  const [sharing, setSharing] = useState<ApiClient>();
  useEffect(() => { setSharing(undefined); }, [shareApi]);
  const [plan, setPlan] = useState<ClientPlan>();
  const [adding, setAdding] = useState(false);
  const [addDownloadPage, setAddDownloadPage] = useState(false);
  const [reviewed, setReviewed] = useState<readonly string[]>();
  const [busy, setBusy] = useState<Action>();
  const [stage, setStage] = useState<Stage>();
  const [notice, setNotice] = useState("");
  const [error, setError] = useState<{ message: string; action: Action; stage: Stage }>();
  const active = useRef<Task | null>(null);
  const checkButton = useRef<HTMLButtonElement>(null);
  const kitButton = useRef<HTMLButtonElement>(null);
  const downloadButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => () => {
    const task = active.current;
    active.current = null;
    task?.controller.abort();
  }, []);
  const plain = ["vanilla", "paper", "purpur", "folia"].includes(instance.core.type);

  const loader = instance.core.type === "fabric" ? loaders["fabric-loader"] : loaders[instance.core.type];
  const offerDownloadPage = kit && kitMods && !plain;
  const canReference = reference && !plain;
  const canShare = !adding || (referenceShare === true && !!reviewed);
  const blocked = !!busy || (adding && !reviewed);
  function editReferences(open: boolean) {
    if (active.current) return;
    setAdding(open);
    setReviewed(undefined);
    setSharing(undefined);
    setError(undefined);
    setPlan(undefined);
    setNotice("");
  }

  function cancel() {
    const task = active.current;
    if (!task || task.stage === "native" || task.stage === "copying") return;
    task.controller.abort();
    active.current = null;
    setBusy(undefined);
    setStage(undefined);
    setNotice("已中止，未保存文件。可以重新核对或下载。");
    const target = busy === "check" ? checkButton.current : busy === "kit" ? kitButton.current : downloadButton.current;
    requestAnimationFrame(() => { if (document.activeElement === document.body) target?.focus(); });
  }

  async function run(action: Action, versions = reviewed) {
    if (active.current || (adding && !versions)) return;
    const controller = new AbortController();
    const { signal } = controller;
    const task: Task = { controller, stage: action === "copy" ? "copying" : "checking" };
    active.current = task;
    function advance(next: Stage) {
      if (signal.aborted) return;
      task.stage = next;
      setStage(next);
    }
    setBusy(action);
    advance(task.stage);
    setError(undefined);
    setNotice("");
    try {
      if (action === "copy") {
        if (!plan && !plain) return;
        await navigator.clipboard.writeText(guide(instance.mcVersion, plan));
        if (!signal.aborted) setNotice(plan ? "已复制安装指引和清单。" : "已复制安装指引。");
        return;
      }
      let checked = plan;
      // A plain client can be generated and checked in one server request.
      // Modded clients must resolve the public manifest before opening a sheet.
      if (action === "check" || (!plain && !checked)) {
        // A fresh check invalidates the previous snapshot and any local comparison,
        // even if the user stops the check or the new version ID is unchanged.
        setPlan(undefined);
        setReviewed(undefined);
        checked = await checkClientPack(instance, signal, versions);
        if (signal.aborted) return;
        setPlan(checked);
        setReviewed(versions);
      }
      if (action === "download" || action === "kit") {
        const result = action === "kit"
          ? await saveClientKit(instance, signal, checked?.versionId, advance, versions, offerDownloadPage && addDownloadPage)
          : await saveClientPack(instance, signal, checked?.versionId, advance, versions);
        if (!signal.aborted) setNotice(result);
      }
    } catch (err) {
      if (signal.aborted) return;
      if (action !== "copy") {
        setReviewed(undefined);
        setPlan(undefined);
      }
      if (canReference && err instanceof MissingModSource) setAdding(true);
      const message = action === "copy" ? "无法访问剪贴板，请手动复制下方指引。"
        : err instanceof TypeError ? "连接中断，请检查网络和管理器连接后重试。"
        : err instanceof SyntaxError ? "收到的清单不完整，请重新检查。"
        : err instanceof Error ? err.message : "操作未完成，请稍后重试。";
      setError({ action, stage: task.stage, message });
    } finally {
      // A cancelled request may resolve after the user has already retried.
      if (active.current === task) {
        active.current = null;
        setBusy(undefined);
        setStage(undefined);
      }
    }
  }

  return <section className="client-pack" aria-label="玩家客户端" aria-busy={!!busy}>
    <div className="client-pack__row">
      <div>
        <h3>玩家客户端</h3>
        <p>Minecraft {instance.mcVersion} · {plain ? "原版客户端" : (loader ?? "模组") + " 客户端"}</p>
      </div>
      <div className="client-pack__buttons">
        <button type="button" ref={checkButton} disabled={blocked} onClick={() => run("check")}>{busy === "check" ? "检查中…" : plan ? "重新检查" : "查看清单"}</button>
        {shareApi && canShare && <button type="button" disabled={!!busy} onClick={() => setSharing(shareApi)}>分享给玩家</button>}
        <button type="button" ref={downloadButton} className="client-pack__download" disabled={blocked} onClick={() => run("download")}>
          下载客户端包
        </button>
      </div>
    </div>
    <p>把 <code>.mrpack</code> 发给朋友，用 Prism Launcher 等兼容启动器导入。包内不含游戏、存档{plain ? "、插件" : ""}或配置。</p>
    <div className="client-pack__tools" role="group" aria-label="玩家工具">
      <a href="/app/#check-pack" className="client-pack__check-link" target="_blank" rel="noopener noreferrer">
        <IconShield size={16} />核对模组或保存离线版
      </a>
      {!plain && <a href="/app/BlockIsle-Mods.html" className="client-pack__check-link" target="_blank" rel="noopener noreferrer">
        <IconDownload size={16} />下载缺少的模组
      </a>}
    </div>
    {kit && <div className="client-pack__kit">
      <IconArchive size={20} />
      <div>
        <p id="player-kit-note"><strong>玩家套件 <span className="client-pack__extension">ZIP</span></strong>
          <span>包含客户端包、安装说明、离线核对工具和校验值。</span></p>
        {offerDownloadPage && <>
          <label className="client-pack__mods-option">
            <input type="checkbox" checked={addDownloadPage} disabled={!!busy} aria-describedby="player-kit-mods-note"
              onChange={event => {
                setAddDownloadPage(event.target.checked);
                setNotice("");
                if (error?.action === "kit") setError(undefined);
              }} />
            附带模组下载页
          </label>
          <p id="player-kit-mods-note">{addDownloadPage
            ? "玩家打开 BlockIsle-Mods.html，确认后从 Modrinth 补齐模组。"
            : "适合已装好游戏和加载器的玩家。套件里不含模组文件。"}</p>
        </>}
      </div>
      <button ref={kitButton} type="button" disabled={blocked}
        aria-describedby={offerDownloadPage && addDownloadPage ? "player-kit-note player-kit-mods-note" : "player-kit-note"}
        onClick={() => run("kit")}>
        导出玩家套件
      </button>
    </div>}
    {canShare && shareApi && sharing === shareApi && <ShareDialog api={shareApi} instance={instance} plan={plan}
      versions={adding ? reviewed : undefined}
      planLabel={plan ? summary(plan) : undefined} onPlan={setPlan} onClose={() => setSharing(undefined)} />}
    {stage && <Progress stage={stage} kit={busy === "kit"} plain={plain} cancel={cancel} />}
    {error && <div className="client-pack__feedback">
      <div>
        <strong>{({ checking: "清单核对未完成", receiving: error.action === "kit" ? "未收到完整玩家套件" : "未收到完整客户端包", verifying: "文件校验未通过",
          native: "未确认保存成功", copying: "未能复制" })[error.stage]}</strong>
        <p role="alert">{error.message}</p>
      </div>
      {(!adding || reviewed) && <button type="button" onClick={() => run(error.action)}>
        {error.action === "check" ? "重试核对" : error.action === "copy" ? "重试复制" : error.action === "kit" ? "重试导出套件" : "重试下载"}
      </button>}
    </div>}
    {canReference && <>
      <div className="client-pack__buttons">
        <button type="button" disabled={!!busy} aria-expanded={adding} onClick={() => editReferences(!adding)}>
          {adding ? "清除补充来源" : "手动放入过模组？补充来源"}
        </button>
        {reviewed && <button type="button" disabled={!!busy} onClick={() => editReferences(true)}>更换来源</button>}
      </div>
      {adding && <div hidden={!!reviewed}>
        <ReferenceVersions instanceId={instance.id} discoveryApi={discoveryApi} busy={!!busy || !!reviewed}
          onReview={ids => void run("check", ids)} />
      </div>}
      {reviewed && plan && <div className="pack-reference" role="status">
        <strong>已匹配 {plan.referenceMatches} 个手动放入的模组</strong>
        <p>已用 {reviewed.length} 个公开版本编号核对。现在可下载客户端包{kit ? "或导出玩家套件" : ""}。
          切换页面后需重新选择来源。{shareApi && (referenceShare
            ? "分享给玩家时会重新核对相同的版本编号。"
            : "当前后台不支持用补充来源生成领取码。")}</p>
      </div>}
    </>}
    {notice && <p role="status">{notice}</p>}
    <details className="client-pack__guide">
      <summary>朋友如何安装并加入游戏？</summary>
      <ol>{steps.map(step => <li key={step}>{step}</li>)}</ol>
      {!plan && plain && <button type="button" disabled={!!busy} onClick={() => run("copy")}>复制安装指引</button>}
    </details>
    {plan && <div className="client-pack__plan">
      <strong>{summary(plan)}</strong>
      {plan.configuredOnly && <p>按实例配置生成，尚无已安装核心的核验记录。请在开服前确认版本。</p>}
      {plan.imported && <p>已核对原包清单。若需要资源包、脚本或自定义配置，请向作者获取完整客户端。</p>}
      <p>{plan.mods.length} 个模组 · 已排除 {plan.excluded} 项
        {plan.downloadBytes > 0 && " · 模组下载量约 " + formatBytes(plan.downloadBytes)}</p>
      {!!plan.exclusions?.length && <div className="client-pack__excluded">
        <strong>仅从玩家包排除，服务端文件不变</strong>
        <Inventory items={plan.exclusions} label="排除原因" render={item => <>
          <b>{item.title}</b> · {exclusionReasons[item.reason]}
          {item.corrected && <p>原包误标为客户端必需，已核实仅服务端需要。</p>}
        </>} />
      </div>}
      {plan.mods.length > 0 && <Inventory items={plan.mods} label="玩家模组" render={m => <>
        <span>{m.client === "required" ? "必需" : "可选"}</span> {m.title} · {m.number || m.version}
      </>} />}
      <button type="button" disabled={!!busy} onClick={() => run("copy")}>复制指引和清单</button>
    </div>}
    {!!plan?.mods.length && plan.mods.every(mod => mod.project) && <PlayerReport key={"feedback-" + plan.versionId} plan={plan} disabled={!!busy} />}
    {plan && <PackComparison key={plan.versionId} plan={plan} disabled={!!busy} />}
  </section>;
}
