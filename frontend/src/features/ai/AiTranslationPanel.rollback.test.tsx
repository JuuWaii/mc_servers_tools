import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AiTranslationPanel } from "./AiTranslationPanel";
import { ApiError } from "../../api/errors";
import type { ApiClient } from "../../api/client";
import type { AiPlanResponse, InstanceSummary, Meta } from "../../api/types";

const instances = [
  { id: "inst-a", name: "A" },
  { id: "inst-b", name: "B" },
] as unknown as InstanceSummary[];
const meta = { capabilities: { ai: { overlay: true, planFile: true, applyFile: true, rollbackFile: true, outboundStub: true, paid: false } } } as unknown as Meta;
const plan: AiPlanResponse = {
  planId: "plan-1", instanceId: "inst-a", relPath: "config.json", baseHash: "a".repeat(64), afterHash: "b".repeat(64), changed: true,
  segments: [{ keyPath: "motd", original: "hello", translated: "你好" }], consentChallenge: "c".repeat(32),
  preview: { provider: "stub", model: "stub", chars: 5, maskedTokens: 0, redactions: [] },
};
function makeApi(rollback = vi.fn(async () => ({ rolledBack: true, runId: "run-1", instanceId: "inst-a", relPath: "config.json", restoredHash: "a".repeat(64) }))) {
  const api = {
    getAiOverlay: vi.fn(async () => ({ items: [] })),
    planAiFile: vi.fn(async () => plan),
    applyAiPlan: vi.fn(async () => ({ applied: true, instanceId: "inst-a", relPath: "config.json", beforeHash: "a".repeat(64), afterHash: "b".repeat(64), runId: "run-1" })),
    rollbackAiFile: rollback,
  } as unknown as ApiClient & { getAiOverlay: ReturnType<typeof vi.fn>; planAiFile: ReturnType<typeof vi.fn>; applyAiPlan: ReturnType<typeof vi.fn>; rollbackAiFile: ReturnType<typeof vi.fn> };
  return api;
}

async function applyPlan(user: ReturnType<typeof userEvent.setup>, api: ReturnType<typeof makeApi>, onNotify: (m: string) => void = () => {}, expectSuccess = true) {
  const result = render(<AiTranslationPanel api={api} meta={meta} instances={instances} onNotify={onNotify} />);
  await screen.findByText(/文件汉化计划/);
  await user.click(screen.getByRole("checkbox"));
  await user.click(screen.getByRole("button", { name: "生成汉化计划" }));
  await screen.findByText(/计划 plan-1/);
  await user.click(screen.getAllByRole("checkbox")[1]!);
  await user.click(screen.getByRole("button", { name: /确认写入/ }));
  if (expectSuccess) await screen.findByText(/已写入：runId run-1/);
  return result;
}

describe("AiTranslationPanel gated rollback", () => {
  it("reads the overlay and rolls back a previous write while AI planning is disabled", async () => {
    const user = userEvent.setup();
    const api = makeApi();
    const offline = { capabilities: { ai: { overlay: true, rollbackFile: true } } } as unknown as Meta;
    const receipt = { instanceId: "inst-a", relPath: "config.json", runId: "run-1", beforeHash: "a".repeat(64), afterHash: "b".repeat(64), expiresAtMs: Date.now() + 60_000 };
    const onReceiptChange = vi.fn();
    render(<AiTranslationPanel api={api} meta={offline} instances={instances} onNotify={() => {}} receipt={receipt} onReceiptChange={onReceiptChange} />);
    await waitFor(() => expect(api.getAiOverlay).toHaveBeenCalledWith("inst-a", "config.json"));
    expect(screen.queryByRole("button", { name: "生成汉化计划" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("checkbox"));
    await user.click(screen.getByRole("button", { name: "撤销本次写入" }));
    await waitFor(() => expect(onReceiptChange).toHaveBeenCalledWith(null));
    expect(api.rollbackAiFile).toHaveBeenCalledWith("run-1");
  });

  it.each([
    ["properties", "server.properties"],
    ["yaml", "config/messages.yml"],
    ["toml", "config/messages.toml"],
  ])("sends the chosen %s format to the file-plan route", async (type, relPath) => {
    const user = userEvent.setup();
    const api = makeApi();
    api.planAiFile.mockResolvedValueOnce({ ...plan, relPath });
    render(<AiTranslationPanel api={api} meta={meta} instances={instances} onNotify={() => {}} />);
    const pathInput = screen.getByRole("textbox", { name: "文件相对路径" });
    await user.clear(pathInput);
    await user.type(pathInput, relPath);
    await user.selectOptions(screen.getByRole("combobox", { name: "格式" }), type);
    expect(screen.getByRole("button", { name: "保存覆盖层" })).toBeDisabled();
    await user.click(screen.getByRole("checkbox"));
    await user.click(screen.getByRole("button", { name: "生成汉化计划" }));
    await screen.findByText(/计划 plan-1/);
    expect(api.planAiFile).toHaveBeenCalledWith({ instanceId: "inst-a", relPath, type, targetLang: "zh", confirmOutbound: true });
    expect(api.applyAiPlan).not.toHaveBeenCalled();
  });

  it("shows undo only after successful same-instance apply; explicit checkbox/hash then rollback", async () => {
    const user = userEvent.setup();
    const api = makeApi();
    await applyPlan(user, api);
    expect(screen.getByText(/撤销只针对本次成功写入/)).toBeInTheDocument();
    const button = screen.getByRole("button", { name: "撤销本次写入" });
    expect(button).toBeDisabled();
    const boxes = screen.getAllByRole("checkbox"); await user.click(boxes[boxes.length - 1]!);
    await user.click(button);
    await waitFor(() => expect(api.rollbackAiFile).toHaveBeenCalledWith("run-1"));
    await waitFor(() => expect(screen.queryByText(/撤销只针对本次成功写入/)).not.toBeInTheDocument());
  });

  it("rejects apply response whose actual instance/path/hash differs from frozen plan", async () => {
    const user = userEvent.setup();
    const api = makeApi();
    api.applyAiPlan.mockResolvedValueOnce({ applied: true, instanceId: "inst-b", relPath: "config.json", beforeHash: "a".repeat(64), afterHash: "b".repeat(64), runId: "run-cross" });
    await applyPlan(user, api, () => {}, false);
    expect(api.rollbackAiFile).not.toHaveBeenCalled();
    expect(screen.queryByText(/撤销只针对本次成功写入/)).not.toBeInTheDocument();
    expect(screen.getByText(/写入响应身份\/哈希与冻结计划不一致/)).toBeInTheDocument();
  });

  it("pending rollback fails closed until resolved; expired window sends no request", async () => {
    const user = userEvent.setup();
    let resolveRollback: (value: unknown) => void = () => {};
    const pending = new Promise((resolve) => { resolveRollback = resolve; });
    const api = makeApi(vi.fn(() => pending) as never);
    await applyPlan(user, api);
    let boxes = screen.getAllByRole("checkbox");
    await user.click(boxes[boxes.length - 1]!);
    await user.click(screen.getByRole("button", { name: "撤销本次写入" }));
    await waitFor(() => expect(api.rollbackAiFile).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("button", { name: "撤销中…" })).toBeDisabled();
    expect(screen.getByText(/已写入：runId run-1/)).toBeInTheDocument();
    resolveRollback({ rolledBack: true, runId: "run-1", instanceId: "inst-a", relPath: "config.json", restoredHash: "a".repeat(64) });
    await waitFor(() => expect(screen.queryByText(/撤销只针对本次成功写入/)).not.toBeInTheDocument());
  });

  it("expired 10m window fails closed without sending the old runId", async () => {
    const user = userEvent.setup();
    const api = makeApi();
    const { rerender } = await applyPlan(user, api);
    const realNow = Date.now();
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    try {
      vi.setSystemTime(realNow + 10 * 60_000 + 1_000);
      rerender(<AiTranslationPanel api={api} meta={meta} instances={instances} onNotify={() => {}} />);
      expect(screen.getByText(/撤销窗口已过期/)).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "撤销本次写入" })).not.toBeInTheDocument();
      expect(api.rollbackAiFile).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects restoredHash mismatch and does not claim undone", async () => {
    const user = userEvent.setup();
    const api = makeApi(vi.fn(async () => ({ rolledBack: true, runId: "run-1", instanceId: "inst-a", relPath: "config.json", restoredHash: "b".repeat(64) })));
    await applyPlan(user, api);
    const boxes = screen.getAllByRole("checkbox"); await user.click(boxes[boxes.length - 1]!);
    await user.click(screen.getByRole("button", { name: "撤销本次写入" }));
    await waitFor(() => expect(api.rollbackAiFile).toHaveBeenCalledTimes(1));
    expect(screen.getByText(/已写入：runId run-1/)).toBeInTheDocument();
    expect(screen.getByText(/restoredHash 必须等于 beforeHash/)).toBeInTheDocument();
    expect(screen.queryByText(/已撤销本次汉化文件写入/)).not.toBeInTheDocument();
  });

  it("drops a late rollback response after A→B→A; no success notification", async () => {
    const user = userEvent.setup();
    let resolveRollback: (value: unknown) => void = () => {};
    const pending = new Promise((resolve) => { resolveRollback = resolve; });
    const api = makeApi(vi.fn(() => pending) as never);
    const onNotify = vi.fn();
    await applyPlan(user, api, onNotify);
    const boxes = screen.getAllByRole("checkbox"); await user.click(boxes[boxes.length - 1]!);
    await user.click(screen.getByRole("button", { name: "撤销本次写入" }));
    await waitFor(() => expect(api.rollbackAiFile).toHaveBeenCalledTimes(1));
    await user.selectOptions(screen.getAllByRole("combobox")[0]!, "inst-b");
    await user.selectOptions(screen.getAllByRole("combobox")[0]!, "inst-a");
    resolveRollback({ rolledBack: true, runId: "run-1", instanceId: "inst-a", relPath: "config.json", restoredHash: "a".repeat(64) });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(onNotify).not.toHaveBeenCalledWith(expect.stringContaining("已撤销"));
    expect(screen.queryByText(/撤销只针对本次成功写入/)).not.toBeInTheDocument();
  });

  it("hides undo after instance switch and never sends old runId", async () => {
    const user = userEvent.setup();
    const api = makeApi();
    await applyPlan(user, api);
    await user.selectOptions(screen.getAllByRole("combobox")[0]!, "inst-b");
    await waitFor(() => expect(screen.queryByText(/撤销只针对本次成功写入/)).not.toBeInTheDocument());
    expect(api.rollbackAiFile).not.toHaveBeenCalled();
  });

  it("failed rollback fails closed without success notification or claiming undone", async () => {
    const user = userEvent.setup();
    const rollback = vi.fn(async () => { throw new ApiError({ code: "ROLLBACK_EXPIRED", message: "expired", status: 410 }); });
    const api = makeApi(rollback);
    await applyPlan(user, api);
    const boxes = screen.getAllByRole("checkbox"); await user.click(boxes[boxes.length - 1]!);
    await user.click(screen.getByRole("button", { name: "撤销本次写入" }));
    await waitFor(() => expect(api.rollbackAiFile).toHaveBeenCalledTimes(1));
    expect(screen.getByText(/已写入：runId run-1/)).toBeInTheDocument();
    expect(screen.queryByText(/已撤销本次汉化文件写入/)).not.toBeInTheDocument();
  });
});
