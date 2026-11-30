// 新建实例对话框：真实 POST /api/v1/instances；错误按 code 显示（不把 409 当成功）。
import { useEffect, useState } from "react";
import { ApiError } from "../../api/errors";
import type { ApiClient } from "../../api/client";
import type { CoreType } from "../../api/types";
import { Button } from "../../components/primitives";
import { Dialog } from "../../components/dialog";

const CORES: CoreType[] = ["paper", "vanilla", "fabric"];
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
  api: ApiClient;
  onClose: () => void;
  onCreated: (instance: CreatedInstance) => void;
}) {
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

  async function submit() {
    if (submitting) return;
    const portNumber = port.trim() === "" ? null : Number(port);
    if (!name.trim()) {
      setError(new ApiError({ code: "VALIDATION_NAME", message: "实例名不能为空", status: 400 }));
      return;
    }
    if (portNumber !== null && (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535)) {
      setError(new ApiError({ code: "VALIDATION_PORT", message: "端口必须是 1–65535 的整数", status: 400 }));
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const response = await api.createInstance({ name: name.trim(), mcVersion: mcVersion.trim(), core, port: portNumber });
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
      description="实例会获得独立的数据根目录、端口与运行记录（逻辑/进程/数据隔离）。创建只写入元数据与目录骨架，不会自动下载服务端。"
      onClose={onClose}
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
          <Button variant="primary" onClick={() => void submit()} disabled={submitting}>
            {submitting ? "创建中…" : "创建实例"}
          </Button>
        </>
      }
    >
      <div className="form">
        <label className="field">
          <span className="field__label">实例名</span>
          <input
            className="field__input"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="例如：生存服"
            autoFocus
            maxLength={80}
            aria-invalid={Boolean(fieldHint && !name.trim())}
          />
        </label>
        <label className="field">
          <span className="field__label">Minecraft 版本</span>
          <input
            className="field__input"
            value={mcVersion}
            onChange={(event) => setMcVersion(event.target.value)}
            placeholder="1.21.4"
            inputMode="text"
          />
        </label>
        <label className="field">
          <span className="field__label">核心</span>
          <select className="field__input" value={core} onChange={(event) => setCore(event.target.value as CoreType)}>
            {CORES.map((item) => (
              <option key={item} value={item}>
                {item}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span className="field__label">端口</span>
          <input
            className="field__input"
            value={port}
            onChange={(event) => setPort(event.target.value)}
            inputMode="numeric"
            placeholder="自动分配"
          />
          <span className="field__hint">留空时从本机可用端口中自动分配。也可以填写 1–65535。</span>
        </label>
        {fieldHint ? (
          <p className="form-error" role="alert">
            {fieldHint}
            {code ? <span className="form-error__code">（{code}）</span> : null}
          </p>
        ) : null}
        {error && !fieldHint ? (
          <p className="form-error" role="alert">
            {errorMessage ?? "创建失败"}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}
