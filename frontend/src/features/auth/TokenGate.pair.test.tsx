import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TokenGate, pairingAllowed } from "./TokenGate";
import { ApiError } from "../../api/errors";
import type { PairSession } from "../../api/types";

function pairOk(token = "scoped-session-token") {
  return vi.fn(async (_code: string, _clientName: string): Promise<PairSession> => ({ token, expiresAtMs: 1, scopes: ["read"], instanceIds: ["a"], sessionId: "sid" }));
}

describe("R6 配对码 UI（Vitest，fixture/mock）", () => {
  it("只在未登录页提供无参数的来宾入口，切换管理员令牌时隐藏", () => {
    const props = { error: null, onSubmit: vi.fn(), pairSession: pairOk() };
    const gate = render(<TokenGate {...props} />);
    expect(screen.getByRole("link", { name: "领取客户端包" })).toHaveAttribute("href", "/app/#get-pack");
    expect(screen.getByRole("link", { name: "打开临时看板" })).toHaveAttribute("href", "/app/#watch");
    gate.rerender(<TokenGate {...props} onCancel={vi.fn()} />);
    expect(screen.queryByRole("navigation", { name: "免登录入口" })).toBeNull();
  });

  it("允许同源 HTTPS / 字面 loopback HTTP，拒绝其它 HTTP/userinfo", () => {
    expect(pairingAllowed({ protocol: "https:", hostname: "mc.example" }).ok).toBe(true);
    expect(pairingAllowed({ protocol: "http:", hostname: "127.0.0.1" }).ok).toBe(true);
    expect(pairingAllowed({ protocol: "http:", hostname: "localhost" }).ok).toBe(true);
    expect(pairingAllowed({ protocol: "http:", hostname: "[::1]" }).ok).toBe(true);
    expect(pairingAllowed({ protocol: "http:", hostname: "evil.example" }).ok).toBe(false);
    expect(pairingAllowed({ protocol: "https:", hostname: "mc.example", username: "u" }).ok).toBe(false);
  });

  it("显式配对成功：清空配对码、只把 token 交给 onSubmit、不渲染 token", async () => {
    const user = userEvent.setup();
    const pair = pairOk("scoped-token-123456");
    const onSubmit = vi.fn();
    render(<TokenGate error={null} onSubmit={onSubmit} pairSession={pair} />);
    const code = screen.getByPlaceholderText("输入管理员生成的配对码");
    expect(code).toHaveAttribute("type", "password");
    await user.type(code, "PAIRCODE");
    await user.click(screen.getByRole("button", { name: "使用配对码登录" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith("scoped-token-123456"));
    expect(pair).toHaveBeenCalledWith("PAIRCODE", "方屿 Web（浏览器）");
    expect(code).toHaveValue("");
    expect(screen.queryByText("scoped-token-123456")).not.toBeInTheDocument();
  });

  it("重复点击只兑换一次，等待中即清空一次性表单", async () => {
    const user = userEvent.setup();
    let resolvePair: (v: PairSession) => void = () => {};
    const pair = vi.fn((_code: string, _clientName: string) => new Promise<PairSession>((resolve) => { resolvePair = resolve; }));
    const onSubmit = vi.fn();
    render(<TokenGate error={null} onSubmit={onSubmit} pairSession={pair} />);
    const code = screen.getByPlaceholderText("输入管理员生成的配对码");
    await user.type(code, "ONCE");
    const button = screen.getByRole("button", { name: "使用配对码登录" });
    // Synchronous double click before React commits the pending state: ref latch must dedupe.
    fireEvent.click(button);
    fireEvent.click(button);
    expect(pair).toHaveBeenCalledTimes(1);
    expect(code).toHaveValue("");
    expect(screen.getByRole("button", { name: "兑换中…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "配对码" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "会话令牌" })).toBeDisabled();
    resolvePair({ token: "session-token-abcdef", expiresAtMs: 1, scopes: ["read"] });
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
  });

  it("501/401 显示安全错误、不调用 onSubmit、不重放配对码", async () => {
    for (const status of [501, 401, 403]) {
      const user = userEvent.setup();
      const pair = vi.fn(async () => { throw new ApiError({ code: status === 501 ? "NOT_IMPLEMENTED" : status === 403 ? "FORBIDDEN" : "UNAUTHORIZED", message: "server says PAIRCODE", status }); });
      const onSubmit = vi.fn();
      const { unmount } = render(<TokenGate error={null} onSubmit={onSubmit} pairSession={pair} />);
      await user.type(screen.getByPlaceholderText("输入管理员生成的配对码"), "PAIRCODE");
      await user.click(screen.getByRole("button", { name: "使用配对码登录" }));
      await screen.findByRole("alert");
      expect(onSubmit).not.toHaveBeenCalled();
      expect(pair).toHaveBeenCalledTimes(1);
      expect(screen.getByPlaceholderText("输入管理员生成的配对码")).toHaveValue("");
      // 不把 code 或服务端 message 直接渲染出来。
      expect(screen.queryByText(/PAIRCODE/)).not.toBeInTheDocument();
      unmount();
    }
  });

  it("无 pairSession 时保留手输令牌兼容模式，不显示配对码控件", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<TokenGate error={null} onSubmit={onSubmit} />);
    expect(screen.queryByText("一次性配对码")).not.toBeInTheDocument();
    await user.type(screen.getByPlaceholderText("粘贴 runtime/session-token 文件内容"), "a".repeat(64));
    await user.click(screen.getByRole("button", { name: "使用此令牌" }));
    expect(onSubmit).toHaveBeenCalledWith("a".repeat(64));
  });
});
