import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ConfigPanel } from "./ConfigPanel";
import type { ApiClient } from "../../api/client";
import type { ConfigDocument, InstanceDetail, Meta } from "../../api/types";

const instance = { id: "inst-1" } as unknown as InstanceDetail;
const meta = { capabilities: { config: true, files: true } } as unknown as Meta;
const doc: ConfigDocument = { path: "server.properties", format: "properties", raw: "motd=hello\n", etag: '"sha256-a"', redactedKeys: [], errors: [] };
const yaml: ConfigDocument = { ...doc, path: "config/plugins/extra file.yml", format: "yml", raw: "# keep\r\nname: before\r\n" };

function makeApi() {
  const api = {
    listFiles: vi.fn(async (_id: string, path: string) => {
      const parent = path === "config/plugins" ? "config" : path === "config" ? "" : null;
      const entries = path === "config/plugins"
        ? [{ name: "extra file.yml", type: "file", editable: true }, { name: "panel.toml", type: "file", editable: true }]
        : path === "config"
          ? [{ name: "plugins", type: "dir" }]
          : [{ name: "config", type: "dir" }, { name: "server.properties", type: "file", editable: true }];
      return { path, parent, entries };
    }),
    readConfig: vi.fn(async (_id: string, path: string) => path === yaml.path ? yaml : doc),
    writeConfig: vi.fn(async () => ({ restartRequired: true })),
  };
  return { ...api, client: api as unknown as ApiClient };
}

describe("ConfigPanel", () => {
  it("opens, edits and saves nested YAML with the full path and ETag, and navigates up", async () => {
    const api = makeApi();
    render(<ConfigPanel api={api.client} meta={meta} instance={instance} onNotify={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: /config/ }));
    fireEvent.click(await screen.findByRole("button", { name: /plugins/ }));
    expect(await screen.findByRole("button", { name: /panel.toml/ })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: /extra file.yml/ }));
    const editor = await screen.findByRole("textbox", { name: `编辑 ${yaml.path}` });
    expect(api.readConfig).toHaveBeenCalledWith(instance.id, yaml.path);
    fireEvent.change(editor, { target: { value: "# keep\nname: after\n" } });
    fireEvent.click(screen.getByRole("button", { name: "保存配置" }));
    expect(await screen.findByText(/需要重启实例/)).toBeInTheDocument();
    expect(api.writeConfig).toHaveBeenCalledWith(instance.id, yaml.path, "# keep\r\nname: after\r\n", yaml.etag);
    fireEvent.click(screen.getByRole("button", { name: /上级目录/ }));
    await screen.findByRole("button", { name: /plugins/ });
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(api.listFiles).toHaveBeenLastCalledWith(instance.id, "config");
  });

  it("opens root properties", async () => {
    const api = makeApi();
    render(<ConfigPanel api={api.client} meta={meta} instance={instance} onNotify={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: /server.properties/ }));
    await waitFor(() => expect(api.readConfig).toHaveBeenCalledWith(instance.id, "server.properties"));
  });

  it("displays parser diagnostics without editing unreadable source", async () => {
    const api = makeApi();
    api.readConfig.mockResolvedValueOnce({ ...doc, raw: null, errors: [{ line: 3, message: "格式无法安全读取" }] });
    render(<ConfigPanel api={api.client} meta={meta} instance={instance} onNotify={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: /server.properties/ }));
    expect(await screen.findByText(/格式无法安全读取/)).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });
});
