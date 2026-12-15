// 新建实例对话框：真实 POST /api/v1/instances；错误按 code 显示（不把 409 当成功）。
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ApiError } from "../../api/errors";
import type { ConsoleClient } from "../../api/console-client";
import type { CoreType, ManagedLoaderChoice } from "../../api/types";
import { Button } from "../../components/primitives";
import { choicesFor } from "./managedLoaderChoices";
import { Dialog } from "../../components/dialog";

const CORES = {
  paper: { label: "Paper", hint: "适合希望使用 Bukkit、Spigot 或 Paper 插件的常规服务器。" },
  vanilla: { label: "Vanilla（原版）", hint: "适合原版玩法，安装来源为 Mojang，使用原版服务端。" },
  fabric: { label: "Fabric", hint: "适合 Fabric 模组。先准备 Fabric 核心，再选择与游戏版本匹配的服务端模组。" },
  purpur: { label: "Purpur", hint: "基于 Paper，提供更多玩法设置，可使用兼容的 Bukkit、Spigot 和 Paper 插件。" },
  folia: { label: "Folia", hint: "使用区域线程，适合玩家分散活动的服务器。请选择明确支持 Folia 的插件。" },
  forge: { label: "Forge", hint: "适合 Forge 模组。" },
  neoforge: { label: "NeoForge", hint: "适合 NeoForge 模组。" },
} satisfies Record<CoreType, { label: string; hint: string }>;
// Older managers expose no list. Only offer the two previously documented
// macOS builds, and leave the actual installation decision to the server.
const priorChoices: ManagedLoaderChoice[] = [
  { source: "forge", gameVersion: "26.3", build: "66.1.8", javaMajor: 25 },
  { source: "neoforge", gameVersion: "26.3", build: "26.3.0.109", javaMajor: 25 },
];

const CORE_OPTIONS = Object.entries(CORES);
const MC_VERSION_RE = /^\d+\.\d+(\.\d+)?$/;
const DEFAULT_VERSION = "1.21.4";

export interface CreatedInstance {
  id: string;
  name: string;
}

export function CreateInstanceDialog({
  open,
  managedLoaders = priorChoices,
  fixedTarget,
  api,
  onClose,
  onCreated,
  onKeptChange,
}: {
  open: boolean;
  onKeptChange?: (kept: boolean) => void;
  fixedTarget?: {
    core: "vanilla" | "paper" | "folia";
    gameVersion: string;
    build: string;
    onUncertain: () => void;
  };
  managedLoaders?: ManagedLoaderChoice[];
  api: ConsoleClient;
  onClose: () => void;
  onCreated: (instance: CreatedInstance) => void;
}) {
  const formId = useId();
  const coreHintId = useId();
  const [name, setName] = useState("");
  const [selectedVersion, setMcVersion] = useState(DEFAULT_VERSION);
  const [selectedCore, setCore] = useState<CoreType>("paper");
  const mcVersion = fixedTarget?.gameVersion ?? selectedVersion;
  const core = fixedTarget?.core ?? selectedCore;
  const sending = useRef(false);
  const [port, setPort] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    if (!open) {
      setName("");
      setPort("");
      setError(null);
      setSubmitting(false);
    }
  }, [open]);

  const kept = submitting || core !== "paper" || mcVersion !== DEFAULT_VERSION;
  useLayoutEffect(() => { onKeptChange?.(kept); }, [kept, onKeptChange]);

  // Keep the chosen core/version, but skip constructing the closed form.
  if (!open) return null;

  const family = core === "forge" || core === "neoforge";
  const choices = family ? choicesFor(core, managedLoaders) : [];
  const activeChoice = choices.find(row => row.gameVersion === mcVersion.trim());

  async function submit() {
    if (sending.current || submitting) return;
    const gameVersion = mcVersion.trim();
    const portNumber = port.trim() === "" ? null : Number(port);
    if (!name.trim()) {
      setError(new ApiError({ code: "VALIDATION_NAME", message: "实例名不能为空", status: 400 }));
      return;
    }
    if (!MC_VERSION_RE.test(gameVersion)) {
      setError(new ApiError({ code: "VALIDATION_VERSION", message: "Minecraft 版本请填写两段或三段数字，例如 1.21.4 或 26.3。", status: 400 }));
      return;
    }
    if (portNumber !== null && (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535)) {
      setError(new ApiError({ code: "VALIDATION_PORT", message: "端口必须是 1–65535 的整数", status: 400 }));
      return;
    }
    sending.current = true;
    setSubmitting(true);
    setError(null);
    try {
      const response = await api.createInstance({ name: name.trim(), mcVersion: gameVersion, core, port: portNumber });
      const instance = response?.instance;
      if (fixedTarget && (!instance || typeof instance.id !== "string" || !instance.id.trim() ||
          instance.name !== name.trim() || instance.mcVersion !== gameVersion || instance.state !== "stopped" ||
          instance.core?.type !== core || !Number.isInteger(instance.port) || instance.port < 1 || instance.port > 65535 ||
          (portNumber !== null && instance.port !== portNumber))) {
        fixedTarget.onUncertain();
        return;
      }
      onCreated({ id: instance.id, name: instance.name });
    } catch (caught) {
      // The daemon may have created the directory before a response was lost.
      // Return to the list for a manual check instead of offering a second POST.
      if (fixedTarget && (!(caught instanceof ApiError) || caught.status >= 500 || caught.status === 408)) {
        fixedTarget.onUncertain();
        return;
      }
      setError(caught);
    } finally {
      sending.current = false;
      setSubmitting(false);
    }
  }

  const code = error instanceof ApiError ? error.code : null;
  const errorMessage = error instanceof ApiError ? error.message : error instanceof Error ? error.message : null;
  const errors: Record<string, string> = {
    INSTANCE_PORT_CONFLICT: "该端口已被其他实例占用，请换一个。",
    INSTANCE_PORT_BUSY: "该端口在系统上无法绑定，请留空自动分配或换一个。",
    INSTANCE_CORE_UNSUPPORTED: "后端暂不支持该核心类型。",
    FORBIDDEN: "当前会话没有创建实例的权限。",
    UNAUTHORIZED: "缺少会话令牌。请通过桌面壳或本机联调代理访问。",
  };
  const fieldHint = code?.startsWith("VALIDATION_") ? errorMessage
    : code && Object.hasOwn(errors, code) ? errors[code] : null;

  return (
    <Dialog
      open={open}
      title={fixedTarget ? "新建匹配实例" : "新建实例"}
      description={fixedTarget
        ? "先创建空实例，核对端口后再确认安装。即使取消安装，实例也会保留。"
        : "填写实例名，选择与玩家客户端一致的版本。创建后再配置 Java 和安装核心。"}
      onClose={() => { if (!submitting) onClose(); }}
      footer={
        <>
          <Button
            variant="secondary"
            onClick={onClose}
            disabled={submitting}
            title="取消创建"
          >
            取消
          </Button>
          <button type="submit" form={formId} className="btn btn--primary" disabled={submitting}>
            {submitting ? "创建中…" : fixedTarget ? "创建并核对" : "创建实例"}
          </button>
        </>
      }
    >
      <form id={formId} className="form create-instance" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        {fixedTarget && <section className="offline-core__package">
          <strong>{CORES[core].label} · Minecraft {mcVersion}</strong>
          <span>来自已下载核心 · 构建 {fixedTarget.build}</span>
          <span>{CORES[core].hint}</span>
        </section>}
        <label className="field">
          <span className="field__label">实例名</span>
          <input
            className="field__input"
            disabled={submitting}
            value={name}
            onChange={(event) => { setName(event.target.value); setError(null); }}
            placeholder="例如：生存服"
            data-initial-focus="true"
            maxLength={80}
            aria-invalid={Boolean(fieldHint && !name.trim())}
          />
        </label>
        {!fixedTarget && <>
          <label className="field">
            <span className="field__label">Minecraft 版本</span>
            <input
              className="field__input"
              value={mcVersion}
              onChange={(event) => { setMcVersion(event.target.value); setError(null); }}
              placeholder="1.21.4"
              inputMode="text"
              aria-invalid={code === "VALIDATION_VERSION"}
            />
          </label>
          <label className="field">
            <span className="field__label">核心</span>
            <select className="field__input" aria-describedby={coreHintId} value={core} onChange={(event) => setCore(event.target.value as CoreType)}>
              {CORE_OPTIONS.map(([value, option]) => (
                <option key={value} value={value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          {family && choices.length ? (
            <div className="loader-choices" role="group" aria-label="可受管安装的版本">
              <p className="field__hint" id={coreHintId}>
                {CORES[core].hint}请选择与模组匹配的游戏版本。
                <span className="sr-only">{choices.map(row => `Minecraft ${row.gameVersion} · ${CORES[core].label} ${row.build} · Java ${row.javaMajor}`).join("。")}</span>
              </p>
              <div className="loader-choices__list">
                {choices.map(({ gameVersion, build, javaMajor }) => {
                  const selected = activeChoice?.gameVersion === gameVersion;
                  return <button type="button" key={gameVersion} aria-pressed={selected}
                    aria-label={`改用 Minecraft ${gameVersion}`} aria-describedby={coreHintId + "-" + gameVersion}
                    onClick={() => { setMcVersion(gameVersion); setError(null); }}>
                    <span>Minecraft {gameVersion}{selected && <span> · 已选</span>}</span>
                    <small id={coreHintId + "-" + gameVersion}>{CORES[core].label} {build} · Java {javaMajor}</small>
                  </button>;
                })}
              </div>
              <p className="field__hint" role="status">{activeChoice
                ? `创建后先绑定 Java ${activeChoice.javaMajor}，再确认运行官方安装器。`
                : "也可以保留输入的版本。其他构建可能仅可下载，请查看安装计划。"}</p>
            </div>
          ) : <p className="field__hint" id={coreHintId}>{CORES[core].hint}
            {family && "当前管理器没有提供可受管安装的构建，请先查看安装计划。"}
          </p>}
        </>}
        <label className="field">
          <span className="field__label">端口</span>
          <input
            className="field__input"
            disabled={submitting}
            value={port}
            onChange={(event) => { setPort(event.target.value); setError(null); }}
            aria-invalid={code === "VALIDATION_PORT" || code === "INSTANCE_PORT_CONFLICT" || code === "INSTANCE_PORT_BUSY"}
            inputMode="numeric"
            placeholder="自动分配"
          />
          <span className="field__hint">留空自动分配，或指定 1–65535 的端口。</span>
        </label>
        {fieldHint ? (
          <p className="form-error" role="alert">
            {fieldHint}
          </p>
        ) : null}
        {error && !fieldHint ? (
          <p className="form-error" role="alert">
            {errorMessage ?? "创建失败"}
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}
