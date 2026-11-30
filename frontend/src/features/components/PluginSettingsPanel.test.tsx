import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import { PluginSettingsPanel } from "./PluginSettingsPanel";
import type { PluginSettingsView } from "./plugin-settings-types";

const view: PluginSettingsView = { files: ["config.yml"], writable: true, document: {
  etag: '"version-one"', file: "config.yml", format: "yml", fields: [
    { id: '["enable"]', path: ["enable"], key: "enable", kind: "boolean", value: true, sensitive: false, label: "启用", description: "Enable this feature." },
    { id: '["mode"]', path: ["mode"], key: "mode", kind: "enum", value: "unknown-mode", sensitive: false, label: "模式", options: ["limited", "full"] },
    { id: '["limit"]', path: ["limit"], key: "limit", kind: "number", value: "9007199254740993", sensitive: false, label: "上限" },
    { id: '["token"]', path: ["token"], key: "token", kind: "unsupported", value: null, sensitive: true },
  ],
} };

function fixture(serverValue = view, translated = false) {
  const read = vi.fn(async () => serverValue);
  const write = vi.fn(async () => ({ etag: '"version-two"', restartRequired: true }));
  const translate = vi.fn(async ({ etag }: { etag: string }) => ({
    etag, provider: null, granted: false, working: false, pendingCount: 0, unavailableCount: 0,
    translations: translated ? [{ id: '["enable"]', label: "启用功能", description: "控制功能是否启用。" }] : [],
  }));
  const api = { readPluginSettings: read, writePluginSettings: write, getPluginSettingsTranslation: translate } as unknown as ApiClient;
  render(<PluginSettingsPanel api={api} instanceId="inst-a" componentId="plugin:b" componentName="Plugin B" onClose={() => {}} />);
  return { read, write, translate };
}

describe("PluginSettingsPanel", () => {
  it("keeps English keys visible and sends changed typed fields for the selected plugin", async () => {
    const { read, write } = fixture();
    expect(await screen.findByRole("dialog", { name: "插件设置" })).toBeInTheDocument();
    expect(await screen.findByText("Enable this feature.")).toBeInTheDocument();
    expect(screen.getByText("enable")).toBeInTheDocument();
    expect(screen.getByText("敏感值已隐藏")).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "模式" })).toHaveValue("unknown-mode");
    const numeric = screen.getByRole("textbox", { name: "上限" });
    expect(numeric).toHaveValue("9007199254740993");
    fireEvent.change(screen.getByRole("combobox", { name: "启用" }), { target: { value: "false" } });
    fireEvent.change(numeric, { target: { value: "9007199254740994" } });
    fireEvent.click(screen.getByRole("button", { name: "保存配置" }));
    expect(await screen.findByText(/下次启动实例时生效/)).toBeInTheDocument();
    expect(read).toHaveBeenCalledWith("inst-a", "plugin:b", undefined);
    expect(write).toHaveBeenCalledWith("inst-a", "plugin:b", "config.yml", '"version-one"', [
      { id: '["enable"]', value: false }, { id: '["limit"]', value: "9007199254740994" },
    ]);
  });

  it("renders Chinese overlay alongside provider-independent English keys and text", async () => {
    const { translate } = fixture(view, true);
    expect(await screen.findByRole("combobox", { name: "启用功能" })).toBeInTheDocument();
    expect(screen.getByText("控制功能是否启用。")).toBeInTheDocument();
    expect(screen.getByText("Enable this feature.")).toBeInTheDocument();
    expect(screen.getByText("enable")).toBeInTheDocument();
    expect(translate).toHaveBeenCalledWith({ instanceId: "inst-a", componentId: "plugin:b", file: "config.yml", etag: '"version-one"' }, expect.any(AbortSignal));
  });

  it("requires an explicit reload after a conflict and keeps remote read-only controls disabled", async () => {
    const { read, write } = fixture();
    write.mockRejectedValueOnce(new ApiError({ code: "PRECONDITION_FAILED", message: "已更新", status: 412 }));
    const checkbox = await screen.findByRole("combobox", { name: "启用" });
    fireEvent.change(checkbox, { target: { value: "false" } });
    fireEvent.click(screen.getByRole("button", { name: "保存配置" }));
    const reload = await screen.findByRole("button", { name: "重新读取配置" });
    expect(screen.getByRole("button", { name: "保存配置" })).toBeDisabled();
    read.mockResolvedValueOnce({ ...view, writable: false });
    fireEvent.click(reload);
    expect(await screen.findByText(/需要操作权限且实例已停服/)).toBeInTheDocument();
    expect(checkbox).toBeDisabled();
    expect(write).toHaveBeenCalledTimes(1);
  });
});
