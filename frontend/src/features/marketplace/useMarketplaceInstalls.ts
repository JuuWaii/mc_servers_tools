import { useCallback, useEffect, useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import type { OperationRecord } from "../../api/types";
import { ApiError } from "../../api/errors";
import type { MarketplaceComponentInstallRequest, MarketplacePackImportRequest } from "./types";

export type InstallIntent = { title: string } & (
  | { mode: "pack"; body: MarketplacePackImportRequest }
  | { mode: "component"; instanceId: string; targetName: string; body: MarketplaceComponentInstallRequest }
);

type SavedAttempt = { key: string; intent: InstallIntent };
type AttemptState = "checking" | "submitting" | "pending" | "missing" | "unavailable" | "rejected" | "operation";
export type InstallAttempt = SavedAttempt & {
  state: AttemptState;
  operation?: OperationRecord;
  retryable?: boolean;
  settling?: boolean;
  error?: unknown;
};

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const HASH = /^[a-f0-9]{128}$/i;
const PROJECT = /^[a-z0-9]{8}$/i;
const TERMINAL = new Set(["succeeded", "failed", "cancelled"]);

export function installedInstance({ intent, operation }: InstallAttempt): string | undefined {
  if (operation?.state !== "succeeded") return;
  if (intent.mode === "component") return intent.instanceId;
  const id = operation.result?.instanceId;
  return id && UUID.test(id) ? id : undefined;
}

export function canRetry({ operation, retryable, settling, state }: InstallAttempt) {
  return state === "operation" && !settling && retryable === true && operation?.error?.code !== "MARKETPLACE_PLAN_STALE"
    && (operation?.state === "failed" || operation?.state === "cancelled");
}

function resourceId(intent: InstallIntent) {
  return intent.mode === "pack" ? intent.body.projectId : intent.body.projectIdOrSlug;
}

export function matchingAttempt(attempts: InstallAttempt[], intent: InstallIntent) {
  return attempts.find(attempt => {
    const previous = attempt.intent;
    if (resourceId(previous) !== resourceId(intent) || previous.body.versionId !== intent.body.versionId) return false;
    if (previous.mode === "component" && intent.mode === "component") {
      if (previous.instanceId !== intent.instanceId) return false;
    } else if (previous.mode === "pack" && intent.mode === "pack") {
      if (previous.body.name !== intent.body.name && (attempt.operation?.state === "succeeded" || attempt.retryable)) return false;
    } else {
      return false;
    }
    return !attempt.retryable || previous.body.expectedSha512 === intent.body.expectedSha512;
  });
}

function isSavedAttempt(value: unknown): value is SavedAttempt {
  const record = value as SavedAttempt | null;
  const intent = record?.intent;
  const body = intent?.body;
  if (!record || typeof record.key !== "string" || !UUID.test(record.key) || !intent
    || typeof intent.title !== "string" || !body || body.confirm !== true
    || typeof body.versionId !== "string" || !PROJECT.test(body.versionId)
    || typeof body.expectedSha512 !== "string" || !HASH.test(body.expectedSha512)) return false;
  if (intent.mode === "pack") {
    return typeof intent.body.projectId === "string" && PROJECT.test(intent.body.projectId)
      && typeof intent.body.name === "string" && intent.body.name.length <= 80
      && typeof intent.body.gameVersion === "string" && (intent.body.loader === null || typeof intent.body.loader === "string");
  }
  return intent.mode === "component" && typeof intent.instanceId === "string" && UUID.test(intent.instanceId)
    && typeof intent.targetName === "string"
    && intent.body.source === "modrinth" && (intent.body.kind === "mod" || intent.body.kind === "plugin")
    && typeof intent.body.projectIdOrSlug === "string" && PROJECT.test(intent.body.projectIdOrSlug);
}

function loadAttempts(storageKey?: string): InstallAttempt[] {
  if (!storageKey) return [];
  try {
    const saved: unknown = JSON.parse(window.sessionStorage.getItem(storageKey) ?? "[]");
    return Array.isArray(saved) ? saved.filter(isSavedAttempt).map(({ key, intent }) => ({ key, intent, state: "checking" })) : [];
  } catch {
    return [];
  }
}

export function useMarketplaceInstalls(api: ApiClient, scope: string | undefined, active: boolean, onInstalled: () => void) {
  const storageKey = scope ? `mc001.marketplace.installs.v1.${scope}` : undefined;
  const [attempts, setAttempts] = useState(() => loadAttempts(storageKey));
  const [storageError, setStorageError] = useState<unknown>(null);
  const current = useRef(attempts);
  const working = useRef(new Set<string>());
  const mounted = useRef(false);
  const notify = useRef(onInstalled);
  notify.current = onInstalled;
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const setView = useCallback((key: string, patch: Partial<InstallAttempt>) => {
    if (!mounted.current) return;
    const next = current.current.map(attempt => attempt.key === key ? { ...attempt, ...patch } : attempt);
    current.current = next;
    setAttempts(next);
  }, []);

  const accept = useCallback((attempt: InstallAttempt, operation: OperationRecord, retryable = false, settling = false) => {
    const { intent } = attempt;
    const expectedKind = intent.mode === "pack" ? "import.commit" : "components.install";
    const expectedTarget = intent.mode === "pack" ? null : intent.instanceId;
    if (!operation.id || operation.kind !== expectedKind || (operation.instanceId ?? null) !== expectedTarget
      || (attempt.operation && attempt.operation.id !== operation.id)) {
      throw new Error("收到与当前目标不匹配的安装操作。");
    }
    setView(attempt.key, { state: "operation", operation, retryable, settling, error: undefined });
    if (mounted.current && operation.state === "succeeded" && attempt.operation?.state !== "succeeded") notify.current();
  }, [setView]);

  const refresh = useCallback(async (key: string) => {
    const attempt = current.current.find(item => item.key === key);
    if (!attempt || working.current.has(key) || (!scope && !attempt.operation)) return;
    working.current.add(key);
    try {
      if (scope) {
        const result = await api.getMarketplaceInstallAttempt(key);
        if (result.operation) accept(attempt, result.operation, result.retryable, result.settling);
        else setView(key, { state: "pending", error: undefined });
      } else if (attempt.operation) {
        const { operation } = await api.getOperation(attempt.operation.id);
        accept(attempt, operation);
      }
    } catch (error) {
      const unresolved = attempt.error instanceof ApiError && attempt.error.code === "MARKETPLACE_ATTEMPT_UNRESOLVED";
      const missing = scope && !attempt.operation && error instanceof ApiError && error.status === 404
        && error.code === "MARKETPLACE_ATTEMPT_NOT_FOUND";
      if (missing && unresolved) return;
      setView(key, { state: missing ? "missing" : "unavailable", error: missing ? attempt.error : error });
    } finally {
      working.current.delete(key);
    }
  }, [api, scope, accept, setView]);

  useEffect(() => {
    if (!active) return;
    const candidates = attempts.filter(attempt => attempt.state === "checking" || attempt.state === "pending"
      || (attempt.state === "operation" && attempt.operation && (attempt.settling || !TERMINAL.has(attempt.operation.state))));
    if (!candidates.length) return;
    const timer = window.setTimeout(() => candidates.forEach(({ key }) => void refresh(key)),
      candidates.some(attempt => attempt.state === "checking") ? 0 : 1000);
    return () => window.clearTimeout(timer);
  }, [active, attempts, refresh]);

  async function post(attempt: InstallAttempt) {
    const { key, intent } = attempt;
    if (working.current.has(key)) return;
    working.current.add(key);
    setView(key, { state: "submitting", error: undefined });
    let checkReceipt = false;
    try {
      const args: [string] | [] = scope ? [key] : [];
      const result = intent.mode === "pack"
        ? await api.importMarketplacePack(intent.body, ...args)
        : await api.installComponent(intent.instanceId, { ...intent.body }, ...args);
      if (!result.operation?.id) throw new Error("服务器未返回安装操作 ID。");
      accept(attempt, result.operation as OperationRecord, result.retryable, result.settling);
    } catch (error) {
      const rejected = error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408;
      setView(key, { state: rejected ? "rejected" : "unavailable", error });
      checkReceipt = Boolean(scope && !rejected);
    } finally {
      working.current.delete(key);
    }
    if (checkReceipt && mounted.current) await refresh(key);
  }

  function start(intent: InstallIntent, replacing?: InstallAttempt): string | undefined {
    if (replacing) {
      const latest = current.current.find(attempt => attempt.key === replacing.key);
      if (!latest || !canRetry(latest) || working.current.has(replacing.key)) return;
    } else {
      const previous = matchingAttempt(current.current, intent);
      if (previous) return previous.key;
    }
    try {
      const nextAttempt: InstallAttempt = { key: window.crypto.randomUUID(), intent, state: "submitting" };
      const next = [nextAttempt, ...current.current.filter(attempt => attempt.key !== replacing?.key)];
      if (storageKey) window.sessionStorage.setItem(storageKey, JSON.stringify(next.map(({ key, intent }) => ({ key, intent }))));
      current.current = next;
      setAttempts(next);
      setStorageError(null);
      void post(nextAttempt);
      return nextAttempt.key;
    } catch {
      setStorageError(new Error("无法保存本次安装记录。请允许当前标签页使用会话存储后重试。"));
    }
  }

  function resume(key: string) {
    const attempt = current.current.find(item => item.key === key);
    if (scope && attempt?.state === "missing") void post(attempt);
  }

  return { attempts, recoveryAvailable: Boolean(scope), storageError, start, refresh, resume };
}

export type MarketplaceInstalls = ReturnType<typeof useMarketplaceInstalls>;
