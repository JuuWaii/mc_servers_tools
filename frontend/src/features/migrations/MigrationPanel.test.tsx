import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MigrationPanel, PUBLICATION_STATUS_LABELS, publicationStatusLabel } from "./MigrationPanel";
import { ApiError } from "../../api/errors";
import type { ApiClient } from "../../api/client";
import type { InstanceDetail, Meta, MigrationPublicationStatus } from "../../api/types";

const instance = { id: "inst-1", name: "测试" } as unknown as InstanceDetail;
const meta = { capabilities: { migrations: { available: true, partial: true, reason: "test" } } } as unknown as Meta;
const migration = { id: "11111111-1111-7111-8111-111111111111", instanceId: "inst-1", fromCore: "paper", fromMcVersion: "1.20.4", toCore: "paper", toMcVersion: "1.21.4", state: "prepared", trialState: "passed", createdAtMs: Date.now() } as const;

function statusFixture(overrides: Partial<MigrationPublicationStatus> = {}): MigrationPublicationStatus {
  return {
    schemaVersion: 1, instanceId: "inst-1", migrationId: migration.id,
    status: "db_checks_passed", reasonCode: null, phase: "backup_ready", migrationState: "prepared",
    checks: [
      { code: "JOURNAL_PRESENT", ok: true, reasonCode: null },
      { code: "BACKUP_MANIFEST_VALID", ok: true, reasonCode: null },
      { code: "TRIAL_FRESH", ok: false, reasonCode: "TRIAL_EVIDENCE_STALE" },
    ],
    notGuarantee: true, metadataOnly: true,
    summary: { readOnly: true, coreHashed: false, pathsExposed: false, diagnosticOnly: true, publishPermission: false, notGuarantee: true, localCoreProof: false, activeReceiptMatched: true, trialReady: true, trialFresh: false, actionRequired: null },
    ...overrides,
  };
}

function makeApi(getStatus: () => Promise<MigrationPublicationStatus>) {
  return {
    listMigrations: vi.fn(async () => ({ items: [migration] })),
    getMigrationPublicationStatus: vi.fn(getStatus),
    trialMigration: vi.fn(),
    publishMigration: vi.fn(),
    recoverMigration: vi.fn(),
    abandonManagedCandidate: vi.fn(async () => ({ migration: { ...migration, state: "rolled_back" } })),
  } as unknown as ApiClient & {
    listMigrations: ReturnType<typeof vi.fn>;
    getMigrationPublicationStatus: ReturnType<typeof vi.fn>;
    trialMigration: ReturnType<typeof vi.fn>;
    publishMigration: ReturnType<typeof vi.fn>;
    recoverMigration: ReturnType<typeof vi.fn>;
    abandonManagedCandidate: ReturnType<typeof vi.fn>;
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

describe("MigrationPanel publication status UX", () => {
  it("does not auto-query; explicit view shows metadata-only + checks, no trial/publish/recover action", async () => {
    const user = userEvent.setup();
    const api = makeApi(async () => statusFixture());
    render(<MigrationPanel api={api} meta={meta} instance={instance} />);
    await screen.findByRole("button", { name: "查看发布状态" });
    expect(api.getMigrationPublicationStatus).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /^(试运行|发布|恢复)/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "查看发布状态" }));
    expect(await screen.findByText(/数据库检查通过（未验文件）/)).toBeInTheDocument();
    expect(screen.getByText(/metadataOnly=true/)).toBeInTheDocument();
    expect(screen.getByText(/不哈希\/校验 JAR 或文件字节/)).toBeInTheDocument();
    expect(screen.getByText(/试运行证据过期/)).toBeInTheDocument();
    expect(api.getMigrationPublicationStatus).toHaveBeenCalledWith("inst-1", migration.id);
    expect(api.trialMigration).not.toHaveBeenCalled();
    expect(api.publishMigration).not.toHaveBeenCalled();
    expect(api.recoverMigration).not.toHaveBeenCalled();
  });

  it("offers candidate abandonment only on the matching status and needs confirmation", async () => {
    const user = userEvent.setup();
    const api = makeApi(async () => statusFixture({
      status: "recovery_required", managed: { action: "try-rollback-unstarted-candidate" },
    }));
    api.getMigrationPublicationStatus.mockResolvedValueOnce(statusFixture({
      status: "recovery_required", managed: { action: "try-rollback-unstarted-candidate" },
    })).mockResolvedValueOnce(statusFixture({ status: "rolled_back", managed: null }));
    render(<MigrationPanel api={api} meta={meta} instance={{ ...instance, state: "stopped" }} />);
    await user.click(await screen.findByRole("button", { name: "查看发布状态" }));
    await user.click(await screen.findByRole("button", { name: "撤销未启动候选" }));
    expect(api.abandonManagedCandidate).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "确认撤销候选" }));
    await waitFor(() => expect(api.abandonManagedCandidate).toHaveBeenCalledWith("inst-1", migration.id));
    expect(await screen.findByText(/状态：已回滚/)).toBeInTheDocument();
  });

  it("confirms the current receipt, waits for rollback, and refreshes the instance", async () => {
    const user = userEvent.setup();
    const receipt = "bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb";
    const oldReceipt = "cccccccc-cccc-7ccc-8ccc-cccccccccccc";
    const api = makeApi(async () => statusFixture({ status: "rolled_back", managed: null }));
    api.getMigrationPublicationStatus.mockResolvedValueOnce(statusFixture({
      status: "committed_metadata_only", managed: { postpublishRollback: { state: "candidate", expectedReceiptId: receipt } },
    }));
    const operation = { id: "op-1", kind: "migration.rollback-published", instanceId: instance.id, state: "running" };
    const rollbackPublishedMigration = vi.fn(async () => ({ operation }));
    const getOperation = vi.fn(async () => ({ operation: {
      ...operation, state: "succeeded", result: { instanceId: instance.id, migrationId: migration.id, receiptId: oldReceipt },
    } }));
    const onRolledBack = vi.fn();
    const publishMeta = { capabilities: { migrations: { available: true, managedPublish: { available: true, targetVersions: [] } } } } as unknown as Meta;
    render(<MigrationPanel api={Object.assign(api, { rollbackPublishedMigration, getOperation })} meta={publishMeta}
      instance={{ ...instance, state: "stopped", mcVersion: "1.21.4", core: { type: "purpur" } } as InstanceDetail} onRolledBack={onRolledBack} />);
    await user.click(await screen.findByRole("button", { name: "查看发布状态" }));
    await user.click(await screen.findByRole("button", { name: "回滚已发布迁移" }));
    expect(rollbackPublishedMigration).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "确认回滚迁移" }));
    expect(rollbackPublishedMigration).toHaveBeenCalledWith(instance.id, migration.id, receipt);
    expect(await screen.findByText(/状态：已回滚/)).toBeInTheDocument();
    expect(getOperation).toHaveBeenCalledWith(operation.id);
    expect(onRolledBack).toHaveBeenCalledOnce();
  });

  it("legacy 404 keeps existing migration rows and says publication status unavailable", async () => {
    const user = userEvent.setup();
    const api = makeApi(async () => { throw new ApiError({ code: "NOT_FOUND", message: "not implemented", status: 404 }); });
    render(<MigrationPanel api={api} meta={meta} instance={instance} />);
    const view = await screen.findByRole("button", { name: "查看发布状态" });
    await user.click(view);
    expect(await screen.findByText(/当前后端未提供 publication-status（404，legacy 兼容）/)).toBeInTheDocument();
    expect(screen.getByText(/11111111-111…/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^(试运行|发布|恢复)/ })).not.toBeInTheDocument();
  });

  it("labels every known publication status and hides unknown raw", () => {
    for (const [key, label] of Object.entries(PUBLICATION_STATUS_LABELS)) {
      expect(publicationStatusLabel(key)).toBe(label);
    }
    expect(publicationStatusLabel("future_status")).toBe("未识别发布状态（原始值已隐藏）");
  });

  it("old A slow response cannot overwrite B after instance switch", async () => {
    const user = userEvent.setup();
    const instanceA = { id: "inst-a", name: "A" } as unknown as InstanceDetail;
    const instanceB = { id: "inst-b", name: "B" } as unknown as InstanceDetail;
    const mA = { ...migration, id: "aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa", instanceId: "inst-a" };
    const mB = { ...migration, id: "bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb", instanceId: "inst-b" };
    const slowA = deferred<MigrationPublicationStatus>();
    const api = {
      listMigrations: vi.fn(async (id: string) => ({ items: id === "inst-a" ? [mA] : [mB] })),
      getMigrationPublicationStatus: vi.fn((_id: string, mid: string) => mid === mA.id
        ? slowA.promise
        : Promise.resolve(statusFixture({ instanceId: "inst-b", migrationId: mB.id, status: "rolled_back", reasonCode: null }))),
    } as unknown as ApiClient;
    const { rerender } = render(<MigrationPanel api={api} meta={meta} instance={instanceA} />);
    await user.click(await screen.findByRole("button", { name: "查看发布状态" }));
    rerender(<MigrationPanel api={api} meta={meta} instance={instanceB} />);
    await screen.findByText(/bbbbbbbb-bbb…/);
    await user.click(await screen.findByRole("button", { name: "查看发布状态" }));
    expect(await screen.findByText(/已回滚/)).toBeInTheDocument();
    slowA.resolve(statusFixture({ instanceId: "inst-a", migrationId: mA.id, status: "stale" }));
    await waitFor(() => expect(screen.queryByText(/状态：证据过期/)).not.toBeInTheDocument());
    expect(screen.getByText(/已回滚/)).toBeInTheDocument();
  });

  it("close/reopen ignores the earlier slow response", async () => {
    const user = userEvent.setup();
    const first = deferred<MigrationPublicationStatus>();
    let calls = 0;
    const api = makeApi(() => (++calls === 1 ? first.promise : Promise.resolve(statusFixture({ status: "rolled_back" }))));
    render(<MigrationPanel api={api} meta={meta} instance={instance} />);
    await user.click(await screen.findByRole("button", { name: "查看发布状态" }));
    await user.click(screen.getByRole("button", { name: "关闭" }));
    await user.click(await screen.findByRole("button", { name: "查看发布状态" }));
    expect(await screen.findByText(/已回滚/)).toBeInTheDocument();
    first.resolve(statusFixture({ status: "stale" }));
    await waitFor(() => expect(screen.queryByText(/状态：证据过期/)).not.toBeInTheDocument());
    expect(screen.getByText(/已回滚/)).toBeInTheDocument();
  });

  it("refuses an envelope whose migrationId identity is wrong, keeps rows", async () => {
    const user = userEvent.setup();
    const api = makeApi(async () => statusFixture({ migrationId: "bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb" }));
    render(<MigrationPanel api={api} meta={meta} instance={instance} />);
    await user.click(await screen.findByRole("button", { name: "查看发布状态" }));
    expect(await screen.findByText(/身份不匹配/)).toBeInTheDocument();
    expect(screen.queryByText(/数据库检查通过/)).not.toBeInTheDocument();
    expect(screen.getByText(/11111111-111…/)).toBeInTheDocument();
  });

  it("refuses unknown status raw text instead of echoing it", async () => {
    const user = userEvent.setup();
    const api = makeApi(async () => statusFixture({ status: "future_status" }));
    render(<MigrationPanel api={api} meta={meta} instance={instance} />);
    await user.click(await screen.findByRole("button", { name: "查看发布状态" }));
    expect(await screen.findByText(/未识别发布状态（原始值已隐藏）/)).toBeInTheDocument();
    expect(screen.queryByText(/future_status/)).not.toBeInTheDocument();
  });

  it("renders — for missing summary fields instead of undefined", async () => {
    const user = userEvent.setup();
    const api = makeApi(async () => statusFixture({ summary: { coreHashed: false, pathsExposed: false, publishPermission: false, diagnosticOnly: true } as MigrationPublicationStatus["summary"] }));
    render(<MigrationPanel api={api} meta={meta} instance={instance} />);
    await user.click(await screen.findByRole("button", { name: "查看发布状态" }));
    const label = await screen.findByText("localCoreProof");
    expect(label.parentElement).toHaveTextContent("localCoreProof—");
    expect(screen.queryByText(/undefined/)).not.toBeInTheDocument();
  });

  it("stale status is diagnostic only; no recovery action is offered", async () => {
    const user = userEvent.setup();
    const api = makeApi(async () => statusFixture({ status: "stale", reasonCode: "TRIAL_EVIDENCE_STALE" }));
    render(<MigrationPanel api={api} meta={meta} instance={instance} />);
    await user.click(await screen.findByRole("button", { name: "查看发布状态" }));
    expect(await screen.findByText(/状态：证据过期/)).toBeInTheDocument();
    expect(screen.getByText(/不提供自动恢复\/发布按钮/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^(试运行|发布|恢复)/ })).not.toBeInTheDocument();
  });
});
