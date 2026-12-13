import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../../api/client";
import type { DownloadSourceList, InstanceDownloads, Meta } from "../../api/types";
import { DownloadSourcesPanel } from "./DownloadSourcesPanel";

const meta = { capabilities: { marketplace: true } } as Meta;
const source: DownloadSourceList["sources"][number] = { id: "paper", name: "PaperMC", official: true, kinds: ["paper"], hashAlgos: ["sha256"] };
const fixture: InstanceDownloads = {
  instanceId: "fixture-a", incomplete: false, truncated: false,
  records: [
    { kind: "core", name: "paper.jar", source: "paper", host: "fill.papermc.io", version: "1.21.4", size: 128,
      recordedAtMs: 1, verification: "publisher", hashes: { sha256: "a".repeat(64) } },
    { kind: "component", name: "manual.jar", source: "local", host: null, version: null, size: 16,
      recordedAtMs: null, verification: "unverified", hashes: { sha256: "b".repeat(64) } },
  ],
};

function setup(instances: DownloadSourceList["instances"]) {
  const listDownloadSources = vi.fn<ApiClient["listDownloadSources"]>(async () => ({ sources: [source], instances, nextCursor: null }));
  const getInstanceDownloads = vi.fn<ApiClient["getInstanceDownloads"]>(async () => fixture);
  const api = { listDownloadSources, getInstanceDownloads } as unknown as ApiClient;
  render(<DownloadSourcesPanel api={api} meta={meta} />);
  return { getInstanceDownloads };
}

describe("Download sources and files", () => {
  it("shows the official catalog and a scoped empty state without querying any file receipts", async () => {
    const api = setup([]);
    expect(await screen.findByText("没有可查看的实例")).toBeVisible();
    expect(screen.getByText("官方发布源")).toBeVisible();
    expect(screen.getByRole("link", { name: "资源市场" })).toHaveAttribute("href", "#/marketplace");
    expect(api.getInstanceDownloads).not.toHaveBeenCalled();
  });

  it("uses the selected ACL instance and distinguishes upstream proof from unverified provenance", async () => {
    const user = userEvent.setup();
    const api = setup([{ id: "fixture-a", name: "Fixture A" }, { id: "fixture-b", name: "Fixture B" }]);
    const select = await screen.findByRole("combobox", { name: "实例" });
    await user.selectOptions(select, "fixture-a");
    const record = await screen.findByText("paper.jar");
    const card = record.closest("details")!;
    const summary = card.querySelector("summary")!;
    expect(summary).toHaveTextContent("已记录发布方校验");
    expect(screen.getByText("来源未核实", { exact: false })).toBeVisible();
    expect(card).not.toHaveAttribute("open");
    select.focus();
    await user.tab();
    expect(summary).toHaveFocus();
    await user.click(summary);
    expect(card).toHaveAttribute("open");
    expect(within(card).getByText("a".repeat(64))).toBeVisible();
    expect(api.getInstanceDownloads).toHaveBeenCalledWith("fixture-a");
    api.getInstanceDownloads.mockResolvedValueOnce({ instanceId: "fixture-b", records: [], incomplete: false, truncated: false });
    await user.selectOptions(select, "fixture-b");
    expect(screen.queryByText("paper.jar")).toBeNull();
    expect(await screen.findByText("没有文件记录")).toBeVisible();
  });
});

it("filters source names and kinds locally and can clear a no-match result", async () => {
  const user = userEvent.setup();
  const api = setup([]);
  const filter = await screen.findByRole("searchbox", { name: "筛选下载来源" });
  await user.type(filter, "核心");
  expect(screen.getByText("PaperMC")).toBeVisible();
  await user.type(filter, "404");
  expect(screen.queryByText("PaperMC")).toBeNull();
  await user.click(screen.getByRole("button", { name: "清空筛选" }));
  expect(screen.getByText("PaperMC")).toBeVisible();
  expect(api.getInstanceDownloads).not.toHaveBeenCalled();
});
