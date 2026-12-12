import { createContext, useContext, useEffect, useState } from "react";
import type { ApiClient } from "../api/client";
import { ApiError } from "../api/errors";
import type { OperationRecord } from "../api/types";
import { useVisibleRead } from "../app/useVisibleRead";

type Kind = "components.install" | "components.upgrade" | "import.commit";
type Receipt = { operation: OperationRecord; problem?: never } | { operation?: never; problem: "rejected" | "unknown" };
type Ticket = { receipt: Promise<Receipt>; last?: OperationRecord };
export type InstallSession = Map<string, Ticket>;
export const InstallSession = createContext<InstallSession | null>(null);

function matches(op: OperationRecord, kind: Kind, instanceId: string | null, id?: string) {
  return typeof op?.id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(op.id) && (!id || op.id === id)
    && op.kind === kind && op.instanceId === instanceId && typeof op.state === "string";
}

function createdId(op: OperationRecord) {
  const id = op.result?.instanceId;
  return typeof id === "string" && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id) ? id : undefined;
}

function finished(op: OperationRecord) {
  return op.state === "succeeded" || op.state === "failed" || op.state === "cancelled";
}

// Keep the original receipt in memory for this login only. No file selection,
// trust checkbox or callback capable of resubmitting a write is retained.
export function useInstallTask(api: ApiClient, kind: Kind, instanceId: string | null, componentId?: string) {
  const session = useContext(InstallSession);
  const [local] = useState<InstallSession>(() => new Map());
  const pending = session ?? local;
  const key = JSON.stringify([kind, instanceId, componentId]);
  const [ticket, setTicket] = useState(() => pending.get(key));

  function submit(write: () => Promise<OperationRecord>) {
    if (ticket || pending.has(key)) return;
    const receipt = write().then<Receipt, Receipt>(
      operation => matches(operation, kind, instanceId) ? { operation } : { problem: "unknown" },
      error => ({ problem: error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408
        ? "rejected" : "unknown" }),
    );
    const next = { receipt };
    pending.set(key, next);
    setTicket(next);
  }

  const [read, retry] = useVisibleRead<Receipt>(async signal => {
    if (!ticket) throw new Error("没有可查询的任务");
    const receipt = await ticket.receipt;
    const current = ticket.last;
    if ("problem" in receipt || signal.aborted || !current) return receipt;
    const original = receipt.operation;
    if (finished(current) && !(kind === "import.commit" && current.state === "succeeded" && !createdId(current))) {
      return { operation: current };
    }
    const { operation } = await api.getOperation(original.id);
    if (!matches(operation, kind, instanceId, original.id) || (finished(current) && operation.state !== current.state)) {
      throw new Error("任务与原提交不匹配");
    }
    return { operation };
  }, [api, ticket, key], {
    enabled: !!ticket,
    interval: state => state.status === "success" && state.data?.operation && !finished(state.data.operation)
      ? 750 : undefined,
  });

  const operation = read.data?.operation ?? ticket?.last;
  const done = !!operation && finished(operation);
  const created = operation?.state === "succeeded" && kind === "import.commit" ? createdId(operation) : undefined;
  const missing = kind === "import.commit" && operation?.state === "succeeded" && !created;
  const problem = read.data?.problem;

  useEffect(() => {
    if (!ticket || pending.get(key) !== ticket) return;
    if (operation) ticket.last = operation;
    if ((done && !missing) || problem) pending.delete(key);
  }, [pending, key, ticket, operation, done, missing, problem]);

  function reset() {
    if (!done && !problem) return;
    if (pending.get(key) === ticket) pending.delete(key);
    setTicket(undefined);
  }

  return { started: !!ticket, operation, done, created, missing, problem, retry, reset,
    unavailable: read.status === "error", reading: read.status === "loading", submit };
}
