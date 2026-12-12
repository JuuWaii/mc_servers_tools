import { useState } from "react";
import type { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import type { InstanceDetail } from "../../api/types";
import { Dialog } from "../../components/dialog";
import { Banner, Button, ErrorState } from "../../components/primitives";

export function RenameInstance({ api, instance, refresh, onNotify }: {
  api: ApiClient; instance: InstanceDetail; refresh: () => void; onNotify: (message: string) => void;
}) {
  const [draft, setDraft] = useState<{ name: string; original: string; etag: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const stale = draft && (draft.etag !== instance.nameEtag || (error instanceof ApiError && error.status === 412));
  const valid = draft && !busy && !stale && draft.name.trim() && draft.name.trim() !== draft.original;
  function close() {
    if (!busy) setDraft(null);
  }
  async function save() {
    if (!valid || !draft) return;
    setBusy(true);
    setError(null);
    try {
      const { instance: updated } = await api.renameInstance(instance.id, draft.name.trim(), draft.etag);
      setDraft(null);
      onNotify(`实例已改名为「${updated.name}」。`);
      refresh();
    } catch (caught) {
      setError(caught);
      if (!(caught instanceof ApiError) || caught.status === 412) refresh();
    } finally {
      setBusy(false);
    }
  }
  return <>
    <button type="button" className="linkish" aria-label="重命名实例" onClick={() => {
      if (!instance.nameEtag) return;
      setDraft({ name: instance.name, original: instance.name, etag: instance.nameEtag });
      setError(null);
    }}>重命名</button>
    <Dialog open={Boolean(draft)} onClose={close} title="重命名实例"
      description="只修改面板显示的名称。实例 ID、存档目录、连接地址和历史记录保持不变。"
      footer={<>
        <Button variant="secondary" onClick={close} disabled={busy}>取消</Button>
        <Button variant="primary" disabled={!valid} onClick={() => void save()}>{busy ? "保存中…" : "保存名称"}</Button>
      </>}>
      {draft && <form className="form instance-name-form" onSubmit={e => { e.preventDefault(); void save(); }}>
        <label className="field">
          <span className="field__label">实例名称</span>
          <input className="field__input" maxLength={80} data-initial-focus="true" value={draft.name}
            disabled={busy} onFocus={e => e.currentTarget.select()}
            onChange={e => { setDraft({ ...draft, name: e.target.value }); if (!stale) setError(null); }} />
        </label>
        {stale && !busy ? <Banner tone="warning">名称已变更，请关闭后核对最新名称，再重新编辑。</Banner>
          : error ? <ErrorState error={error} compact /> : null}
      </form>}
    </Dialog>
  </>;
}
