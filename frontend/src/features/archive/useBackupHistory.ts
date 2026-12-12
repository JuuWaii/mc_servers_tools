import { useState } from "react";
import type { ApiClient } from "../../api/client";
import type { BackupCategory, BackupRecord } from "../../api/types";
import { useAsync } from "../../app/hooks";

interface Page {
  items: BackupRecord[];
  nextCursor?: string | null;
}

export function useBackupHistory(api: ApiClient, instanceId: string, enabled: boolean, worldId: string, category: BackupCategory | "all") {
  const key = JSON.stringify([worldId, category]);
  const filters = { worldId: worldId || undefined, category: category === "all" ? undefined : category };
  const [state, reload] = useAsync(async () => {
    try { return { key, page: enabled ? await api.listBackups(instanceId, filters) : { items: [], nextCursor: null } }; }
    catch (error) { return { key, error }; }
  }, [api, instanceId, enabled, key]);
  const current = state.status === "success" && state.data?.key === key ? state.data : null;
  const first = current?.page ?? null;
  const [extra, setExtra] = useState<{ base: Page; page: Page; loading?: boolean; error?: unknown } | null>(null);
  const more = first && extra?.base === first ? extra : null;
  const nextCursor = more ? more.page.nextCursor : first?.nextCursor;

  function refresh() {
    setExtra(null);
    reload();
  }

  async function loadMore() {
    if (!first || !nextCursor || more?.loading) return;
    const previous = more?.page ?? { items: [], nextCursor };
    const request = { base: first, page: previous, loading: true };
    setExtra(request);
    try {
      const next = await api.listBackups(instanceId, { ...filters, cursor: nextCursor });
      setExtra(current => current === request ? {
        base: first, page: { items: [...previous.items, ...next.items], nextCursor: next.nextCursor },
      } : current);
    } catch (error) {
      setExtra(current => current === request ? { base: first, page: previous, error } : current);
    }
  }

  return {
    items: [...(first?.items ?? []), ...(more?.page.items ?? [])],
    status: first ? "success" : current && "error" in current ? "error" : "loading",
    error: current?.error,
    nextCursor, loadingMore: more?.loading ?? false, moreError: more?.error, refresh, loadMore,
  };
}
