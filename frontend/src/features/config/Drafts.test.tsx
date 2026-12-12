import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ConfigPanel } from "./ConfigPanel";
import { ServerPropertiesPanel } from "./ServerPropertiesPanel";
import { ConfigSession, useConfigSession } from "./drafts";
import { ApiError } from "../../api/errors";
import type { ApiClient } from "../../api/client";
import type { ConfigDocument, InstanceDetail, Meta, ServerPropertiesDocument } from "../../api/types";

function fixture() {
  const doc: ServerPropertiesDocument = {
    canEdit: true, exists: true, etag: "p1", port: 25565, portEdit: { etag: "port1", stopped: true },
    managedNeedsSync: true, managedValues: {},
    properties: [
      { line: 3, key: "motd", value: "Original", managed: false, sensitive: false },
      { line: 4, key: "server-port", value: "25565", managed: true, sensitive: false },
      { line: 5, key: "rcon.password", value: null, managed: false, sensitive: true },
    ],
    catalog: [
      { key: "online-mode", type: "boolean", label: "验证 Minecraft 玩家账号", managed: false, defaultValue: "true" },
      { key: "gamemode", type: "enum", label: "默认游戏模式", managed: false, options: [{ value: "1", label: "创造" }] },
      { key: "difficulty", type: "enum", label: "游戏难度", managed: false, options: [{ value: "2", label: "普通" }] },
      { key: "max-players", type: "integer", label: "最大玩家数", managed: false, min: 0, max: 100 },
      { key: "motd", type: "text", label: "服务器公告", managed: false },
      { key: "server-port", type: "integer", label: "游戏监听端口", managed: true },
    ],
  };
  const api = {
    listFiles: vi.fn(async (_id: string, path: string) => ({ path, parent: path ? "" : null,
      entries: path ? ["a.json", "b.json"].map(name => ({ name, type: "file", editable: true })) : [{ name: "config", type: "dir" }] })),
    readConfig: vi.fn(async (id: string, path: string): Promise<ConfigDocument> => ({
      path, raw: id + path, etag: "v1", redactedKeys: [], errors: [],
    })),
    writeConfig: vi.fn(async () => ({ restartRequired: true })),
    readServerProperties: vi.fn(async () => doc),
    writeServerProperties: vi.fn(async () => ({ restartRequired: true })),
  };
  function App({ id = "A", tab = "properties", auth = 1, state = "stopped", operate = true }: {
    id?: string; tab?: string; auth?: number; state?: string; operate?: boolean;
  }) {
    const client = api as unknown as ApiClient;
    const meta = { capabilities: { config: true, files: true }, canOperateInstances: operate } as Meta;
    return <ConfigSession.Provider value={useConfigSession(auth)}>
      {tab === "config" ? <ConfigPanel api={client} meta={meta} instance={{ id } as InstanceDetail} onNotify={() => {}} />
        : tab === "properties" ? <ServerPropertiesPanel api={client} instanceId={id} instanceState={state} onNotify={() => {}} /> : null}
    </ConfigSession.Provider>;
  }
  return { App, doc, api };
}

const button = (name: string | RegExp) => screen.getByRole("button", { name });
const click = (name: string | RegExp) => fireEvent.click(button(name));
const fill = (element: HTMLElement, value: string) => fireEvent.change(element, { target: { value } });
const openFile = async () => {
  fireEvent.click(await screen.findByTitle("config"));
  fireEvent.click(await screen.findByTitle("a.json"));
  return screen.findByLabelText("编辑 config/a.json");
};

describe("session-only configuration drafts", () => {
  it("keeps files isolated by instance, directory and path, then clears at an auth change", async () => {
    const { App } = fixture();
    const view = render(<App tab="config" />);
    fill(await openFile(), "temporary-edit");
    fireEvent.click(screen.getByTitle("b.json"));
    expect(await screen.findByLabelText("编辑 config/b.json")).toHaveValue("Aconfig/b.json");
    click("上级目录");
    fireEvent.click(await screen.findByTitle("config"));
    fireEvent.click(await screen.findByTitle("a.json"));
    expect(await screen.findByLabelText("编辑 config/a.json")).toHaveValue("temporary-edit");
    view.rerender(<App id="B" tab="config" />);
    expect(await openFile()).toHaveValue("Bconfig/a.json");
    view.rerender(<App tab="tasks" />);
    expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(false);
    view.rerender(<App tab="config" />);
    expect(await screen.findByLabelText("编辑 config/a.json")).toHaveValue("temporary-edit");
    expect(JSON.stringify([localStorage, sessionStorage])).not.toContain("temporary-edit");
    view.rerender(<App tab="config" auth={2} />);
    expect(await openFile()).toHaveValue("Aconfig/a.json");
    expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(true);
  });

  it("settles an in-flight save across routes without erasing another file", async () => {
    const { App, api } = fixture();
    let resolve!: (data: { restartRequired: boolean }) => void;
    api.writeConfig.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    const view = render(<App tab="config" />);
    fill(await openFile(), "first");
    click("保存配置");
    view.rerender(<App tab="tasks" />);
    view.rerender(<App tab="config" />);
    expect(await screen.findByLabelText("编辑 config/a.json")).toHaveAttribute("readonly");
    fireEvent.click(await screen.findByTitle("b.json"));
    fill(await screen.findByLabelText("编辑 config/b.json"), "second");
    await act(async () => resolve({ restartRequired: true }));
    expect(screen.getByLabelText("编辑 config/b.json")).toHaveValue("second");
    fireEvent.click(screen.getByTitle("a.json"));
    expect(await screen.findByText(/需要重启实例/)).toBeVisible();
    expect(api.writeConfig).toHaveBeenCalledTimes(1);
  });

  it("prevents editing files and properties in read-only sessions", async () => {
    const { App, api, doc } = fixture();
    const view = render(<App tab="config" operate={false} />);
    expect(await openFile()).toHaveAttribute("readonly");
    expect(screen.queryByText("保存配置")).toBeNull();
    api.readServerProperties.mockResolvedValue({ ...doc, canEdit: false });
    view.rerender(<App />);
    expect(await screen.findByRole("textbox", { name: /motd/ })).toBeDisabled();
    expect(screen.getByLabelText("实例端口")).toBeDisabled();
    expect(screen.queryByText("添加属性")).toBeNull();
    expect(screen.queryByText("保存服务器属性")).toBeNull();
  });

  it("preserves unfinished additions and network sync, and discards only after confirmation", async () => {
    const { App, api } = fixture();
    const view = render(<App />);
    fill(await screen.findByRole("textbox", { name: /motd/ }), "draft");
    click("添加属性");
    fill(screen.getByLabelText("英文属性键"), "custom.flag");
    fill(screen.getByLabelText("新属性值"), "mixed");
    fireEvent.click(screen.getByLabelText("保存时同步托管网络设置"));
    view.rerender(<App id="B" />);
    expect(await screen.findByRole("textbox", { name: /motd/ })).toHaveValue("Original");
    view.rerender(<App />);
    expect(await screen.findByRole("textbox", { name: /motd/ })).toHaveValue("draft");
    expect(screen.getByLabelText("新属性值")).toHaveValue("mixed");
    expect(screen.getByLabelText("保存时同步托管网络设置")).toBeChecked();
    expect(button("保存服务器属性")).toBeDisabled();
    click("重新读取配置");
    click("继续编辑");
    click("加入改动");
    expect(button("保存服务器属性")).toBeEnabled();
    click("放弃改动");
    click("放弃并重新读取");
    expect(await screen.findByRole("textbox", { name: /motd/ })).toHaveValue("Original");
    expect(api.writeServerProperties).not.toHaveBeenCalled();
  });

  it("keeps the original rows on external changes, including instance-state refresh", async () => {
    const { App, doc, api } = fixture();
    const view = render(<App />);
    fill(await screen.findByRole("textbox", { name: /motd/ }), "draft");
    api.readServerProperties.mockResolvedValue({ ...doc, etag: "new", properties: [] });
    view.rerender(<App state="running" />);
    expect(await screen.findByText(/文件或端口已变化/)).toBeVisible();
    expect(screen.getByRole("textbox", { name: /motd/ })).toHaveValue("draft");
    expect(button("保存服务器属性")).toBeDisabled();
    expect(api.writeServerProperties).not.toHaveBeenCalled();
  });

  it("keeps the write precondition and draft after 412, including on remount", async () => {
    const { App, api } = fixture();
    api.writeServerProperties.mockRejectedValueOnce(new ApiError({ code: "PRECONDITION_FAILED", status: 412, message: "changed" }));
    const view = render(<App />);
    fill(await screen.findByRole("textbox", { name: /motd/ }), "draft");
    click("保存服务器属性");
    await screen.findByText(/文件或端口已变化/);
    expect(api.writeServerProperties).toHaveBeenCalledWith("A", { changes: [{ line: 3, key: "motd", value: "draft" }], additions: [], syncManaged: false }, "p1");
    view.rerender(<App tab="tasks" />);
    view.rerender(<App />);
    expect(await screen.findByRole("textbox", { name: /motd/ })).toHaveValue("draft");
    expect(button("保存服务器属性")).toBeDisabled();
  });

  it("requires explicit additions, respects legacy enums and checks numbers, protected and managed rows", async () => {
    const { App, api } = fixture();
    render(<App />);
    const search = await screen.findByLabelText("搜索属性");
    expect(screen.queryByRole("combobox", { name: /online-mode/ })).toBeNull();
    expect(screen.getByText(/游戏默认值 true/)).toBeVisible();
    expect(screen.getByText(/保留原值/)).toBeVisible();
    expect(screen.queryByLabelText("移除 server-port")).toBeNull();
    fill(search, "人数");
    click("添加 max-players");
    fill(screen.getByRole("textbox", { name: /max-players/ }), "101");
    expect(button("保存服务器属性")).toBeDisabled();
    fill(screen.getByRole("textbox", { name: /max-players/ }), "33");
    fill(search, "");
    click("添加 online-mode");
    click("添加 gamemode");
    click("添加 difficulty");
    fill(screen.getByRole("combobox", { name: /gamemode/ }), "1");
    fill(screen.getByRole("combobox", { name: /difficulty/ }), "2");
    click("已改 4");
    expect(screen.queryByRole("textbox", { name: /motd/ })).toBeNull();
    expect(screen.getByLabelText("实例端口")).toBeDisabled();
    click("保存服务器属性");
    await waitFor(() => expect(api.writeServerProperties).toHaveBeenCalledWith("A", {
      changes: [], additions: [{ key: "max-players", value: "33" }, { key: "online-mode", value: "true" },
        { key: "gamemode", value: "1" }, { key: "difficulty", value: "2" }], syncManaged: false,
    }, "p1"));
  });

  it("saves port independently using the original port revision and blocks editing while running", async () => {
    const { App, api } = fixture();
    const view = render(<App />);
    fill(await screen.findByLabelText("实例端口"), "25570");
    expect(screen.getByRole("textbox", { name: /motd/ })).toBeDisabled();
    view.rerender(<App tab="tasks" />);
    view.rerender(<App state="running" />);
    expect(await screen.findByLabelText("实例端口")).toHaveValue("25570");
    expect(button("保存端口")).toBeDisabled();
    view.rerender(<App />);
    await waitFor(() => expect(button("保存端口")).toBeEnabled());
    click("保存端口");
    expect(api.writeServerProperties).toHaveBeenCalledWith("A", { port: 25570 }, "port1");
  });
});
