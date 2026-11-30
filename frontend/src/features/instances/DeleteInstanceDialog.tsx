import { useCallback, useEffect, useState } from "react";
import type { ApiClient } from "../../api/client";
import type { DeleteInstanceResult, InstanceDetail } from "../../api/types";
import { Dialog } from "../../components/dialog";
import { Banner, Button, ErrorState } from "../../components/primitives";

export function DeleteInstanceDialog({ open, api, instance, onClose, onDeleted }: {
  open: boolean; api: ApiClient; instance: InstanceDetail; onClose: () => void; onDeleted: (result: DeleteInstanceResult) => void;
}) {
  const [confirmedOnce, setConfirmedOnce] = useState(false);
  const [purge, setPurge] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const stopped = instance.state === "stopped";

  useEffect(() => {
    if (!open) { setConfirmedOnce(false); setPurge(false); setError(null); }
  }, [open]);

  const cancel = useCallback(() => {
    if (busy) return;
    setConfirmedOnce(false);
    setPurge(false);
    setError(null);
    onClose();
  }, [busy, onClose]);

  async function submit() {
    if (!open || !stopped || !confirmedOnce || busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api.deleteInstance(instance.id, { confirmName: instance.name, purgeData: purge });
      onDeleted(result);
      onClose();
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog key={confirmedOnce ? "final" : "initial"} open={open} title={confirmedOnce ? "再次确认删除实例" : "删除实例"}
      description={confirmedOnce ? (purge ? "此操作会永久移除实例数据。" : "实例将从列表移除，数据会保留在本机回收目录。")
        : "选择如何处理实例数据。下一步会再次确认。"}
      destructive onClose={cancel}
      footer={<>
        <Button variant="secondary" onClick={cancel} data-cancel="true" disabled={busy}>取消</Button>
        {confirmedOnce ? <Button variant="danger" onClick={() => void submit()} disabled={!stopped || busy}>
          {busy ? "删除中…" : purge ? "确认永久删除" : "确认删除"}
        </Button> : <Button variant="danger" onClick={() => setConfirmedOnce(true)} disabled={!stopped}>继续</Button>}
      </>}>
      <div className="form">
        <p>实例 <strong>{instance.name}</strong></p>
        {!stopped ? <Banner tone="warning">请先停止实例，再删除。</Banner> : null}
        {!confirmedOnce ? <label className="checkline">
          <input type="checkbox" checked={purge} disabled={!stopped} onChange={event => setPurge(event.target.checked)} />
          <span>永久删除实例数据</span>
        </label> : null}
        {error ? <ErrorState error={error} compact /> : null}
      </div>
    </Dialog>
  );
}
