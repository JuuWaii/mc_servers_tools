import { useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import { Dialog } from "../../components/dialog";
import { Button, ErrorState } from "../../components/primitives";

type Props = {
  api: Pick<ApiClient, "prepareRepair">;
  instanceId: string;
  revision: string;
  name: string;
  refresh: () => void;
  onPrepared?: () => void;
};

// Mount for one instance and one observation only. The server verifies both
// again after obtaining the instance lock. No automatic retry is safe here.
export function PrepareRepair({ api, instanceId, revision, name, refresh, onPrepared }: Props) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const pending = useRef(false);
  const close = () => {
    if (pending.current) return;
    setOpen(false);
    if (error) refresh();
    setError(undefined);
  };
  const confirm = async () => {
    if (pending.current || error) return;
    pending.current = true;
    setBusy(true);
    try {
      const reply = await api.prepareRepair(instanceId, revision);
      if (reply?.state !== "stopped" || reply.save !== "unconfirmed") throw Error("请刷新实例状态后再操作。");
      setOpen(false);
      onPrepared?.();
      refresh();
    } catch (reason) {
      setError(reason instanceof ApiError ? reason : Error("未确认实例状态，请关闭后刷新。"));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  return <div className="instance-line repair-offer">
    <span>进程已异常退出。要调整组件或配置，请先进入停服维护。</span>
    <Button onClick={() => setOpen(true)}>进入停服维护</Button>
    <Dialog open={open} onClose={close} title="将实例转为已停止？"
      description="方屿会再次确认进程已退出。此操作不会启动或终止进程，也不会修改世界、组件或配置。"
      footer={<>
        <Button variant="secondary" disabled={busy} onClick={close}>{error ? "关闭并刷新" : "取消"}</Button>
        <Button variant="primary" disabled={busy || !!error} onClick={() => void confirm()}>
          {busy ? "核对中…" : "确认进入维护"}
        </Button>
      </>}>
      <p><strong>{name}</strong> 上次退出时未确认世界保存。进入维护后，本次排查卡片会收起，启动日志仍可查看。建议先复制排查摘要，修改前备份世界。</p>
      {error ? <ErrorState error={error} compact /> : null}
    </Dialog>
  </div>;
}
