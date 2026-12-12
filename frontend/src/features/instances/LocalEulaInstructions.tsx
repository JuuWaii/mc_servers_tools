import { useState } from "react";
import { Banner, Button } from "../../components/primitives";

type EulaReply = { state: "accepted" | "cancelled" | "error"; reason?: string };
type EulaHost = { webkit?: { messageHandlers?: { confirmInstanceEula?: { postMessage(id: string): Promise<EulaReply> } } } };

const EULA_ERRORS: Partial<Record<string, string>> = {
  EULA_CHANGED: "实例或 EULA 文件已变化。请重新查看并确认。",
  EULA_CONFIRMATION_EXPIRED: "确认已过期。请重新打开确认框。",
  EULA_REQUIRED: "EULA 文件格式或位置无法核验。请检查实例目录后重试。",
  INSTANCE_BUSY: "实例正在执行其他操作。请稍候重试。",
  EULA_INSTANCE_BUSY: "请停止实例并完成正在进行的迁移，再确认协议。",
  FORBIDDEN: "当前会话无法确认 EULA。请在运行该实例的 Mac 上打开 MC-001 桌面应用。",
};

export function LocalEulaInstructions({ instanceId, onRefresh, busy, compact = false, allowConfirmation = true }: {
  compact?: boolean;
  allowConfirmation?: boolean;
  instanceId: string;
  onRefresh: () => void | Promise<unknown>;
  busy: boolean;
}) {
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bridge = allowConfirmation && (window as Window & EulaHost).webkit?.messageHandlers?.confirmInstanceEula;

  async function confirm() {
    if (!bridge || confirming) return;
    setConfirming(true);
    setError(null);
    try {
      const reply = await bridge.postMessage(instanceId);
      if (reply.state === "accepted") await onRefresh();
      if (reply.state === "error") {
        const message = reply.reason && Object.hasOwn(EULA_ERRORS, reply.reason) ? EULA_ERRORS[reply.reason] : null;
        setError(message ?? "未能确认记录。请刷新启动检查，或重新确认。");
      }
    } catch {
      setError("未能确认记录。请刷新启动检查，或重新确认。");
    } finally {
      setConfirming(false);
    }
  }

  const content = <>
    <p>请阅读 <a href="https://www.minecraft.net/en-us/eula" target="_blank" rel="noreferrer">Minecraft 官方协议</a>。{bridge
      ? "阅读后，可为当前实例打开同意确认。"
      : "请在运行此实例的 Mac 上用 MC-001 桌面应用确认。"}</p>
    {bridge ? <Button variant="secondary" disabled={busy || confirming} onClick={() => void confirm()}>
      {confirming ? "等待确认…" : "确认 Minecraft EULA"}
    </Button> : null}{" "}
    {!compact && <Button variant="ghost" disabled={busy || confirming} onClick={() => void onRefresh()}>刷新启动检查</Button>}
    {error ? <p role="alert">{error}</p> : null}
  </>;
  return compact ? <div className="instance-line launch-checks__step">{content}</div> : <Banner tone="warning">{content}</Banner>;
}
