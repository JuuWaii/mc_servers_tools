import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ApiClient } from "../../api/client";
import type { ExitDiagnosis, InstanceDetail, Meta } from "../../api/types";
import { ExitAdvice } from "./ExitAdvice";
import { InstancePage } from "./InstancePage";

const sample: ExitDiagnosis = { code: "heap", exitedAtMs: 1765611123000, seq: 42, scanned: 17, partial: true };
const report = () => within(screen.getByRole("region", { name: "异常退出排查" }));
const copy = () => report().getByRole("button", { name: "复制排查摘要" });
afterEach(() => vi.restoreAllMocks());

describe("local exit advice", () => {
  it.each([
    ["port", "properties", "查看端口设置"], ["heap", "memory", "查看内存设置"],
    ["native-memory", "memory", "查看内存设置"], ["java-version", "java", "查看 Java 绑定"],
    ["mod-conflict", "components", "核对组件"], ["eula", "prepare", "查看开服准备"],
    ["storage-full", "disk", "查看磁盘剩余空间"], ["invalid-jar", "core", "查看核心安装"],
    ["world-lock", "logs", "查看启动日志"], ["permission", "logs", "查看启动日志"],
    ["fabric-download-timeout", "logs", "查看启动日志"], ["unknown", "logs", "查看启动日志"],
  ] as const)("offers one scoped shortcut for %s and keeps log navigation", (code, target, name) => {
    const run = vi.fn(), logs = vi.fn();
    const seq = code === "unknown" ? null : sample.seq;
    render(<ExitAdvice diagnosis={{ ...sample, code, seq }} logs={logs} targets={{ [target]: run }} />);
    expect(logs).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(report().getByRole("button", { name })).toBeVisible();
    if (target !== "logs") {
      fireEvent.click(report().getByText(name));
      expect(run).toHaveBeenCalledOnce();
    }
    fireEvent.click(report().getByText("排查步骤与依据"));
    expect(report().getByText(/记录可能截断/)).toBeVisible();
    expect(report().getByText(/检查了 17 行/).textContent?.includes("第 42 行")).toBe(seq !== null);
    fireEvent.click(report().getByRole("button", { name: "查看启动日志" }));
    expect(logs).toHaveBeenCalledExactlyOnceWith(seq);
  });

  it("preserves the original log button for absent, malformed and unrecognised fields", () => {
    const logs = vi.fn();
    const view = (diagnosis?: ExitDiagnosis) => <ExitAdvice diagnosis={diagnosis} targets={{ memory: vi.fn() }} logs={logs} />;
    const { rerender } = render(view());
    fireEvent.click(screen.getByText("查看启动日志"));
    expect(logs).toHaveBeenCalledExactlyOnceWith(null);
    for (const invalid of [
      { code: "__proto__" }, { code: "toString" }, { code: "unknown" }, { code: "private" }, { code: ["heap"] },
      { exitedAtMs: 0 }, { exitedAtMs: NaN }, { exitedAtMs: 9e15 }, { exitedAtMs: "123" }, { seq: null },
      { seq: -1 }, { seq: "42" }, { seq: 1.5 }, { seq: 2 ** 54 }, { scanned: -1 }, { scanned: 0 },
      { scanned: Infinity }, { scanned: 2.1 }, { partial: 1 }, { partial: undefined },
    ]) {
      rerender(view({ ...sample, ...invalid } as ExitDiagnosis));
      expect(screen.getByText("上次进程异常退出")).toBeVisible();
      expect(screen.queryByText("复制排查摘要")).toBeNull();
      expect(screen.queryByText("查看内存设置")).toBeNull();
    }
  });

  it("does not invent evidence or grant log access when a shortcut is unavailable", () => {
    const { rerender } = render(<ExitAdvice diagnosis={sample} targets={{}} logs={vi.fn()} />);
    expect(screen.queryByText("查看内存设置")).toBeNull();
    expect(screen.getByText("查看启动日志")).toBeVisible();
    rerender(<ExitAdvice diagnosis={{ ...sample, code: "unknown", scanned: 0, seq: null, partial: false }} targets={{}} />);
    expect(screen.getByText("没有可供排查的日志")).toBeVisible();
    expect(screen.queryByText("查看启动日志")).toBeNull();
    fireEvent.click(screen.getByText("排查步骤与依据"));
    expect(screen.getByText(/没有可检查的日志行/)).toBeVisible();
    expect(screen.queryByText(/记录可能截断/)).toBeNull();
  });

  it("ignores duplicate activation and stale clipboard failure on a new exit", async () => {
    const user = userEvent.setup();
    let fail!: () => void;
    const write = vi.spyOn(navigator.clipboard, "writeText").mockImplementation(() => new Promise((_, reject) => {
      fail = () => reject(new Error("sensitive platform error"));
    }));
    const view = (seq: number) => <ExitAdvice diagnosis={{ ...sample, seq }} targets={{}} />;
    const { rerender } = render(view(42));
    await user.click(copy());
    expect(copy()).toBeDisabled();
    fireEvent.click(copy());
    expect(write).toHaveBeenCalledOnce();
    rerender(view(43));
    fail();
    await user.tab();
    expect(copy()).toBeEnabled();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByText(/sensitive/)).toBeNull();
  });
});

describe("instance overview exit handling", () => {
  const tab = vi.fn();
  function overview(id: string, state: InstanceDetail["state"], logs: boolean, diagnosis?: ExitDiagnosis) {
    const data = { id, state, name: "private name", stateReason: "private reason", core: { type: "vanilla" },
      port: 25565, mcVersion: "1.21.4", isolation: { rootDir: "/private/test" }, metrics: {}, exitDiagnosis: diagnosis } as InstanceDetail;
    const meta = { canOperateInstances: false, capabilities: {
      instances: { list: true, get: true, create: false }, events: { sse: false }, actions: {}, logs, console: true,
    } } as Meta;
    return <InstancePage api={{} as ApiClient} meta={meta} tab="overview" onTabChange={tab}
      state={{ status: "success", data, error: null, loadedAtMs: sample.exitedAtMs }}
      reload={vi.fn()} onDeleted={vi.fn()} onNotify={vi.fn()} onBack={vi.fn()} />;
  }

  it("copies only the allowlisted clue, instructions and validated numbers across clipboard paths", async () => {
    const user = userEvent.setup();
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValueOnce().mockRejectedValueOnce(new Error("private error"));
    const extra = { ...sample, line: "private log", token: "private token", reason: "private reason",
      url: "https://private.invalid/", name: "private", stateReason: "private", steps: ["private"] };
    const { rerender } = render(overview("private-id", "crashed", true, extra));
    copy().focus();
    await user.keyboard("{Enter}");
    expect(report().getByText(/已复制排查摘要/)).toBeVisible();
    const text = write.mock.calls[0]![0];
    expect(text).toContain("Java 堆内存可能不足");
    expect(text).toContain("本轮检查了 17 行 · 线索对应控制台第 42 行");
    expect(text).toContain("无法据此确定退出原因");
    expect(text).not.toMatch(/private|25565|1\.21\.4|vanilla/);
    await user.click(copy());
    const field = report().getByRole("textbox", { name: /请手动复制/ });
    expect(field).toHaveValue(text);
    expect(field).toHaveAttribute("readonly");
    await user.click(report().getByText("排查步骤与依据"));
    rerender(overview("another-id", "crashed", false, sample));
    expect(report().queryByRole("textbox")).toBeNull();
    expect(report().queryByText("查看启动日志")).toBeNull();
    expect(report().getByText("排查步骤与依据").parentElement).not.toHaveAttribute("open");
    for (const state of ["starting", "running", "stopped"] as const) {
      rerender(overview("another-id", state, true, sample));
      expect(screen.queryByLabelText("异常退出排查")).toBeNull();
      expect(screen.queryByText("上次进程异常退出")).toBeNull();
    }
  });

  it("uses a log shortcut when the checklist already links to the same settings", async () => {
    const { props } = overview("x", "crashed", true, { ...sample, code: "port" });
    const api = { getStartupEligibility: vi.fn().mockResolvedValue({
      instanceId: "x", schemaVersion: 1, eligibility: "blocked", checks: [{ code: "PORT_CONFIGURED", ok: false }],
    }) } as unknown as ApiClient;
    const meta = { ...props.meta, capabilities: { ...props.meta.capabilities, serverProperties: true, startupEligibility: true } };
    render(<InstancePage {...props} api={api} meta={meta} />);
    expect(await screen.findByText("查看服务器属性")).toBeVisible();
    expect(report().queryByText("查看端口设置")).toBeNull();
    expect(report().getByText("查看启动日志")).toBeVisible();
  });

  it("uses the matched log location only when present and permitted", () => {
    const { rerender } = render(overview("x", "crashed", true, sample));
    fireEvent.click(report().getByText("查看启动日志"));
    expect(tab).toHaveBeenCalledWith("console", { kind: "log", seq: 42 });
    rerender(overview("x", "crashed", true));
    fireEvent.click(screen.getByText("查看启动日志"));
    expect(tab).toHaveBeenLastCalledWith("console", { kind: "logs" });
    rerender(overview("x", "crashed", false));
    expect(screen.queryByText("查看启动日志")).toBeNull();
  });
});
