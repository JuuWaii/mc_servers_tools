import { createContext, useContext, useEffect, useMemo, useSyncExternalStore } from "react";
import type { ConfigDocument, ServerPropertiesDocument } from "../../api/types";
import { ApiError } from "../../api/errors";
import { Dialog } from "../../components/dialog";
import { Button } from "../../components/primitives";

export interface PropertyDraft {
  base: ServerPropertiesDocument;
  edits: Record<number, string | null>;
  additions: Record<string, string>;
  syncManaged: boolean;
  port?: string;
  newKey: string;
  newValue: string;
}

interface Edit<T> {
  draft?: T;
  saving?: boolean;
  error?: unknown;
  notice?: string;
  revision?: number;
}

type FileEdit = Edit<{ base: ConfigDocument; text: string }>;
type PropertyEdit = Edit<PropertyDraft>;

// A workspace outlives route components, but never its authentication session.
// The immutable snapshot lets an in-flight save settle even after navigation.
class Workspace {
  private listeners = new Set<() => void>();
  private state = {
    dir: "", path: "",
    files: new Map<string, FileEdit>(),
    properties: {} as PropertyEdit,
  };
  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private publish(change: Partial<typeof this.state>) {
    this.state = { ...this.state, ...change };
    this.listeners.forEach(listener => listener());
  }
  select = (dir: string, path = "") => this.publish({ dir, path });
  updateFile = (path: string, update: FileEdit) => {
    const files = new Map(this.state.files);
    if (Object.keys(update).length) files.set(path, update);
    else files.delete(path);
    this.publish({ files });
    if (update.notice) window.setTimeout(() => {
      if (this.state.files.get(path) === update) this.updateFile(path, { revision: update.revision });
    }, 8000);
  };
  updateProperties = (properties: PropertyEdit) => {
    this.publish({ properties });
    if (properties.notice) window.setTimeout(() => {
      if (this.state.properties === properties) this.updateProperties({ revision: properties.revision });
    }, 8000);
  };
  get dirty() {
    return !!this.state.properties.draft || [...this.state.files.values()].some(edit => edit.draft);
  }
}

export const ConfigSession = createContext<Map<string, Workspace> | null>(null);

export function useConfigSession(authRevision: number) {
  const session = useMemo(() => new Map<string, Workspace>(), [authRevision]);
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (![...session.values()].some(workspace => workspace.dirty)) return;
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [session]);
  return session;
}

export function useWorkspace(instanceId: string) {
  const session = useContext(ConfigSession);
  const workspace = useMemo(() => {
    const current = session?.get(instanceId) ?? new Workspace();
    session?.set(instanceId, current);
    return current;
  }, [session, instanceId]);
  const state = useSyncExternalStore(workspace.subscribe, workspace.snapshot);
  return { ...state, select: workspace.select, updateFile: workspace.updateFile, updateProperties: workspace.updateProperties };
}

export function isConflict(error: unknown) {
  return error instanceof ApiError && error.status === 412;
}

export function DiscardDialog({ open, name, onClose, onDiscard }: {
  open: boolean;
  name: string;
  onClose: () => void;
  onDiscard: () => void;
}) {
  return <Dialog open={open} title="放弃未保存的改动？" onClose={onClose} destructive
    footer={<>
      <Button data-cancel="true" onClick={onClose}>继续编辑</Button>
      <Button variant="danger" onClick={() => { onClose(); onDiscard(); }}>放弃并重新读取</Button>
    </>}>
    <p className="draft-path">将清除 {name} 的本次草稿，重新读取磁盘文件。此操作无法撤销。</p>
  </Dialog>;
}
