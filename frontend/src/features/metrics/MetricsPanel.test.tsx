import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { MetricsPanel } from "./MetricsPanel";
import type { ApiClient } from "../../api/client";
import type { InstanceDetail, InstanceMetrics } from "../../api/types";

const instance = { id: "inst-1", state: "running" } as unknown as InstanceDetail;
function apiFor(metrics: InstanceMetrics) {
  return { getInstanceMetrics: vi.fn(async () => ({ metrics })) } as unknown as ApiClient;
}
const base: InstanceMetrics = {
  instanceId: "inst-1", sampledAtMs: 1, process: null, disk: null,
  players: { online: null, max: null, reason: "no-source" }, tps: null, mspt: null,
  tpsReason: "no-source", msptReason: "no-source",
};

describe("MetricsPanel factual no-source vs process sample unavailable", () => {
  it("shows process-exists sample failure instead of no-source/blank", async () => {
    const api = apiFor({ ...base, process: { pid: 42, cpuPercent: null, rssBytes: null, uptimeMs: 1000 }, disk: { totalBytes: 1024, freeBytes: 512, usedBytes: 512 } });
    render(<MetricsPanel api={api} instance={instance} />);
    expect(await screen.findAllByText("进程存在但本次采样不可用")).toHaveLength(2);
    expect(screen.getAllByText("服务端未提供").length).toBeGreaterThan(0); // players/TPS remain no-source
  });

  it("shows zero players and the capacity when both were measured", async () => {
    const api = apiFor({ ...base, players: { online: 0, max: 20, reason: null } });
    render(<MetricsPanel api={api} instance={instance} />);
    expect(await screen.findByText("0 / 20")).toHaveAttribute("title", "来源：Minecraft Status");
  });

  it("keeps stopped/no-process as no-source", async () => {
    const api = apiFor(base);
    render(<MetricsPanel api={api} instance={{ ...instance, state: "stopped" } as unknown as InstanceDetail} />);
    expect(await screen.findAllByText("服务端未提供")).not.toHaveLength(0);
    expect(screen.queryByText("进程存在但本次采样不可用")).not.toBeInTheDocument();
  });
});
