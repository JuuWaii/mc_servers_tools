// 新建实例对话框：真实 POST /api/v1/instances；错误按 code 显示（不把 409 当成功）。
import { useEffect, useId, useState } from "react";
import { ApiError } from "../../api/errors";
import type { ConsoleClient } from "../../api/console-client";
import type { CoreType } from "../../api/types";
import { Button } from "../../components/primitives";
import { Dialog } from "../../components/dialog";

const CORES = {
  paper: { label: "Paper", hint: "适合希望使用 Bukkit、Spigot 或 Paper 插件的常规服务器。" },
  vanilla: { label: "Vanilla（原版）", hint: "适合原版玩法，安装来源为 Mojang，使用原版服务端。" },
  fabric: { label: "Fabric", hint: "适合 Fabric 模组。先准备 Fabric 核心，再选择与游戏版本匹配的服务端模组。" },
  purpur: { label: "Purpur", hint: "基于 Paper，提供更多玩法设置，可使用兼容的 Bukkit、Spigot 和 Paper 插件。" },
  folia: { label: "Folia", hint: "使用区域线程，适合玩家分散活动的服务器。请选择明确支持 Folia 的插件。" },
  forge: { label: "Forge", hint: "适合 Forge 模组。macOS 受管安装支持 Minecraft 26.3 的 Forge 66.1.8，需要绑定 Java 25 并确认官方安装器。其他构建以安装计划为准，可能仅可下载。" },
  neoforge: { label: "NeoForge", hint: "适合 NeoForge 模组。macOS 受管安装支持 Minecraft 26.3 的 NeoForge 26.3.0.109，需要绑定 Java 25 并确认官方安装器。其他构建以安装计划为准，可能仅可下载。" },
} satisfies Record<CoreType, { label: string; hint: string }>;
const CORE_OPTIONS = Object.entries(CORES);
const MC_VERSION_RE = /^\d+\.\d+(\.\d+)?$/;
const DEFAULT_VERSION = "1.21.4";

export interface CreatedInstance {
  id: string;
  name: string;
}

export function CreateInstanceDialog({
  open,
  api,
  onClose,
  onCreated,
}: {
  open: boolean;
  api: ConsoleClient;
  onClose: () => void;
  onCreated: (instance: CreatedInstance) => void;
}) {
  const formId = useId();
  const coreHintId = useId();
  const [name, setName] = useState("");
  const [mcVersion, setMcVersion] = useState(DEFAULT_VERSION);
  const [core, setCore] = useState<CoreType>("paper");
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

  // Keep the chosen core/version, but skip constructing the closed form.
  if (!open) return null;

  async function submit() {
    if (submitting) return;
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
    setSubmitting(true);
    setError(null);
    try {
      const response = await api.createInstance({ name: name.trim(), mcVersion: gameVersion, core, port: portNumber });
      onCreated({ id: response.instance.id, name: response.instance.name });
    } catch (caught) {
      setError(caught);
    } finally {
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
      title="新建实例"
      description="填写实例名，选择与玩家客户端一致的版本。创建后再配置 Java 和安装核心。"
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
            {submitting ? "创建中…" : "创建实例"}
          </button>
        </>
      }
    >
      <form id={formId} className="form create-instance" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <label className="field">
          <span className="field__label">实例名</span>
          <input
            className="field__input"
            value={name}
            onChange={(event) => { setName(event.target.value); setError(null); }}
            placeholder="例如：生存服"
            data-initial-focus="true"
            maxLength={80}
            aria-invalid={Boolean(fieldHint && !name.trim())}
          />
        </label>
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
        <p className="field__hint" id={coreHintId}>{CORES[core].hint}
          {(core === "forge" || core === "neoforge") && mcVersion.trim() !== "26.3" &&
            <button type="button" className="linkish" onClick={() => { setMcVersion("26.3"); setError(null); }}>
              改用 Minecraft 26.3
            </button>}
        </p>
        <label className="field">
          <span className="field__label">端口</span>
          <input
            className="field__input"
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
