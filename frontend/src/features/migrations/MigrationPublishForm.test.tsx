import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../../api/client";
import type { InstanceDetail } from "../../api/types";
import { MigrationPublishForm } from "./MigrationPublishForm";

const source = {
  id: "instance-a", name: "Vanilla 测试实例", mcVersion: "1.21.3", state: "stopped",
  core: { type: "vanilla", loader: null },
} as InstanceDetail;
const checksum = "a".repeat(32);

function fixtures(planVersion = "1.21.4") {
  const api = {
    planCore: vi.fn(async () => ({ plan: {
      source: "purpur", gameVersion: planVersion, artifact: {
        upstream: { build: "2415" }, hashes: { md5: checksum }, fileName: "purpur-2415.jar",
      },
    } })),
    publishManagedMigration: vi.fn(async () => ({
      operation: { id: "operation-1", instanceId: source.id, state: "queued" },
    })),
    getOperation: vi.fn(async () => ({
      operation: { id: "operation-1", instanceId: source.id, state: "succeeded", progress: { phase: "published" } },
    })),
  };
  return { api: api as unknown as ApiClient, mocks: api };
}

describe("managed migration publication", () => {
  it("pins the official build and checksum after explicit review and waits for backend completion", async () => {
    const { api, mocks } = fixtures();
    const onPublished = vi.fn();
    render(<MigrationPublishForm api={api} instance={source} targetVersions={["1.21.4", "1.21.5"]} onPublished={onPublished} />);
    fireEvent.click(screen.getByRole("button", { name: "核对官方工件" }));
    const review = await screen.findByRole("dialog");
    expect(within(review).getByText("Purpur 1.21.4 build 2415")).toBeInTheDocument();
    expect(within(review).getByText(checksum)).toBeInTheDocument();
    expect(mocks.publishManagedMigration).not.toHaveBeenCalled();
    fireEvent.click(within(review).getByRole("button", { name: "信任此工件并发布" }));
    expect(mocks.publishManagedMigration).toHaveBeenCalledWith(source.id, {
      targetCore: "purpur", targetMcVersion: "1.21.4", build: "2415", expectedMd5: checksum, trustJar: true,
    });
    expect(onPublished).not.toHaveBeenCalled();
    await waitFor(() => expect(onPublished).toHaveBeenCalledTimes(1), { timeout: 2500 });
  });

  it("rejects a plan for the wrong version before allowing confirmation", async () => {
    const { api, mocks } = fixtures("1.21.5");
    render(<MigrationPublishForm api={api} instance={source} targetVersions={["1.21.4"]} onPublished={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "核对官方工件" }));
    expect(await screen.findByText("无法确认目标构建及上游校验值")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(mocks.publishManagedMigration).not.toHaveBeenCalled();
  });
});
