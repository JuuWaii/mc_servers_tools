import { useEffect, useRef, useState } from "react";
import { checkClientPack, saveClientPack, type ClientPlan } from "../../api/client-pack";
import type { InstanceDetail } from "../../api/types";
import "./client-pack.css";

type Props = { instance: InstanceDetail };
const loaders: Record<string, string> = { "fabric-loader": "Fabric", forge: "Forge", neoforge: "NeoForge" };
const exclusionReasons = {
  modrinth: "Modrinth 明确标注不支持客户端",
  fabric: "Fabric 文件声明仅限服务端",
  pack: "原包标注不支持客户端",
};
const install = "在 Prism Launcher 中选择「添加实例 → 导入」，打开 .mrpack 文件。按提示下载内容，使用拥有 Java 版的账号启动，再添加服务器。";

function summary(plan: ClientPlan) {
  const deps = plan.dependencies;
  const key = Object.keys(loaders).find(name => deps[name]);
  return "Minecraft " + deps.minecraft + " · " + (key ? loaders[key] + " " + deps[key] : "原版");
}

function guide(plan: ClientPlan) {
  return [summary(plan), install,
    ...(plan.configuredOnly ? ["按实例配置生成，开服前请确认版本。"] : []),
    ...plan.mods.map(m => (m.client === "required" ? "必需" : "可选") + " · " + m.title + " " + (m.number ?? "") + " (" + m.version + ")"),
    "仅含版本和公开模组清单。若整合包需要专用配置，请联系作者。"].join("\n");
}

export function ClientPack({ instance }: Props) {
  const key = [instance.id, instance.mcVersion, instance.core.type, instance.core.loaderVersion].join("/");
  return <ClientTools key={key} instance={instance} />;
}

function ClientTools({ instance }: Props) {
  const [plan, setPlan] = useState<ClientPlan>();
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const plain = ["vanilla", "paper", "purpur", "folia"].includes(instance.core.type);

  async function run(action: "download" | "check" | "copy") {
    if (active.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    active.current = controller;
    setBusy(action);
    setError("");
    setNotice("");
    try {
      if (action === "download") {
        // Keep one-click export while showing any corrections to the owner.
        const checked = plan ?? (plain ? undefined : await checkClientPack(instance, signal));
        if (signal.aborted) return;
        if (checked) setPlan(checked);
        const result = await saveClientPack(instance, signal, checked?.versionId);
        if (!signal.aborted) setNotice(result);
      } else if (action === "copy" && plan) {
        await navigator.clipboard.writeText(guide(plan));
        if (!signal.aborted) setNotice("已复制安装指引和清单。");
      } else {
        const result = await checkClientPack(instance, signal);
        if (!signal.aborted) setPlan(result);
      }
    } catch (err) {
      if (signal.aborted) return;
      if (action !== "copy") setPlan(undefined);
      setError(action === "copy" ? "无法访问剪贴板，请手动复制下方指引。"
        : err instanceof Error && !(err instanceof TypeError) ? err.message : "连接失败，请稍后重试。");
    } finally {
      if (!signal.aborted) setBusy("");
      active.current = null;
    }
  }

  return <section className="client-pack" aria-label="玩家客户端">
    <div className="client-pack__row">
      <div>
        <h3>玩家客户端</h3>
        <p>Minecraft {instance.mcVersion} · {plain ? "原版客户端，不含服务端插件" : "核对加载器与 Modrinth 公开模组"}</p>
      </div>
      <div className="client-pack__buttons">
        <button type="button" disabled={!!busy} onClick={() => run("check")}>{busy === "check" ? "检查中…" : plan ? "重新检查" : "查看清单"}</button>
        <button type="button" className="client-pack__download" disabled={!!busy} onClick={() => run("download")}>
          {busy === "download" ? "正在准备…" : "下载客户端包"}
        </button>
      </div>
    </div>
    <p>将 .mrpack 分享给玩家，用 Prism Launcher 等兼容启动器导入。按实例版本生成，不含游戏本体、存档或配置。</p>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {plan && <div className="client-pack__plan">
      <strong>{summary(plan)}</strong>
      {plan.configuredOnly && <p>按实例配置生成，尚无已安装核心的核验记录。请在开服前确认版本。</p>}
      {plan.imported && <p>已核对原包清单。若需要资源包、脚本或自定义配置，请向作者获取完整客户端。</p>}
      <p>{plan.mods.length} 个模组 · 已排除 {plan.excluded} 项
        {plan.downloadBytes > 0 && " · 模组下载量约 " + (plan.downloadBytes / 1048576).toFixed(1) + " MiB"}</p>
      {!!plan.exclusions?.length && <div className="client-pack__excluded">
        <strong>仅从玩家包排除，服务端文件不变</strong>
        <ul>{plan.exclusions.map(item => <li key={item.version}>
          <b>{item.title}</b> · {exclusionReasons[item.reason]}
          {item.corrected && <p>原包误标为客户端必需，已核实仅服务端需要。</p>}
        </li>)}</ul>
      </div>}
      {plan.mods.length > 0 && <ul aria-label="玩家模组">{plan.mods.map(m => <li key={m.version}>
        <span>{m.client === "required" ? "必需" : "可选"}</span> {m.title} · {m.number || m.version}
      </li>)}</ul>}
      <p>{install}</p>
      <button type="button" disabled={!!busy} onClick={() => run("copy")}>复制指引和清单</button>
    </div>}
  </section>;
}
