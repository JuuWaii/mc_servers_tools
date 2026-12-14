import { createHash, webcrypto } from "node:crypto";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error Server exporter does not include TypeScript declarations.
import { clientArchive } from "../../../../backend/runtime/client-pack/archive.js";
import { ApiClient } from "../../api/client";
import { checkClientPack, saveClientPack } from "../../api/client-pack";
import type { InstanceDetail } from "../../api/types";
import { ClientPack } from "./ClientPack";
import { parseVersionText } from "./ReferenceVersions";

const instance = { id: "89832e22-1288-4ce6-a38b-3a85c27f779b", core: { type: "fabric" }, mcVersion: "1.21.4" } as InstanceDetail;
const context = "/instances/" + instance.id + "/client-pack";
const versions = ["v0000001", "v0000002"];
const deps = { minecraft: "1.21.4", "fabric-loader": "0.16.14" };
const hash = (text: string | Uint8Array, format: string) => createHash(format).update(text).digest("hex");
function previous() {
  const content = "private content";
  const { archive } = clientArchive(deps, [{
    path: "mods/p0000001-v0000001.jar",
    hashes: { sha1: hash(content, "sha1"), sha512: hash(content, "sha512") },
    env: { client: "required", server: "optional" },
    downloads: ["https://cdn.modrinth.com/data/p0000001/versions/v0000001/secret.jar"],
    fileSize: content.length,
  }]);
  return new File([Uint8Array.from(archive)], "private-name.mrpack");
}

const plan = { ready: true, dependencies: deps, versionId: "e".repeat(64), excluded: 0, downloadBytes: 13,
  referenceMatches: 1, mods: [{ project: "p0000001", title: "Moon", version: "v0000001", client: "required" }] };
const json = (data: unknown) => new Response(JSON.stringify(data));
const button = (name: string) => screen.getByRole("button", { name });
const press = (name: string) => fireEvent.click(button(name));
const open = async () => {
  press("手动放入过模组？补充来源");
  return await screen.findByLabelText(/Modrinth 版本编号或版本链接/);
};
async function mount(fetchPack: (path: string, init: RequestInit) => Promise<Response>, reference = true, referenceShare = false) {
  vi.stubGlobal("crypto", webcrypto);
  const api = new ApiClient({ tokenProvider: () => "test-session", fetchImpl: async (url, init) =>
    String(url).endsWith(instance.id) ? json({ instance }) : fetchPack(String(url), init!) });
  const detail = (await api.getInstance(instance.id)).instance;
  const view = render(<ClientPack instance={detail} kit reference={reference} referenceShare={referenceShare} shareApi={api} />);
  return { ...view, detail, api };
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("补充公开模组来源", () => {
  it("never resolves pasted links and rejects unknown hosts, paths or query data", () => {
    expect(parseVersionText("v0000001，v0000001 https://modrinth.com/mod/moon/version/v0000002")).toEqual(versions);
    expect(parseVersionText("https://cdn.modrinth.com/data/p0000001/versions/v0000001/demo.jar")).toEqual([versions[0]]);
    expect(parseVersionText("aB123456 Ab123456")).toHaveLength(2);
    for (const bad of ["secret.jar", "https://example.org/mod/a/version/v0000001", "/Users/person/a.jar",
      "v0000001 https://modrinth.com/mod/moon/version/v0000002?private=yes", "https://modrinth.com/mod/a/version/1.1",
      Array.from({ length: 513 }, (_, i) => String(i).padStart(8, "0")).join(" ")]) expect(parseVersionText(bad)).toBeNull();
  });

  it("never adds a new action for older backends", async () => {
    const send = vi.fn();
    await mount(send, false);
    expect(screen.queryByText(/补充来源/)).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps the old pack local until confirmation and pins only public IDs to both desktop exports", async () => {
    const postMessage = vi.fn(async () => ({ state: "saved" }));
    vi.stubGlobal("webkit", { messageHandlers: { saveClientPack: { postMessage }, saveClientKit: { postMessage } } });
    const calls: { path: string; init: RequestInit }[] = [];
    await mount(async (path, init) => { calls.push({ path, init }); return json(plan); });
    const input = await open();
    fireEvent.change(screen.getByLabelText("选择来源清单"), { target: { files: [previous()] } });
    await screen.findByText("已读取 1 个版本");
    fireEvent.change(input, { target: { value: "v0000001 v0000002" } });
    expect(screen.queryByText("分享给玩家")).toBeNull();
    expect(button("下载客户端包")).toBeDisabled();
    expect(button("导出玩家套件")).toBeDisabled();
    expect(calls).toHaveLength(0);
    press("核对补充来源");
    await screen.findByText("已匹配 1 个手动放入的模组");
    expect(calls).toHaveLength(1);
    expect(screen.queryByText("分享给玩家")).toBeNull();
    expect(screen.getByText(/当前后台不支持用补充来源生成领取码/)).toBeVisible();
    expect(calls[0]!.path.endsWith(context + "/reference")).toBe(true);
    expect(calls[0]!.init).toMatchObject({ method: "POST", body: JSON.stringify({ versions }), redirect: "error", cache: "no-store" });
    expect(JSON.stringify(calls)).not.toMatch(/secret|private|\.jar|sha512/);
    for (const [i, label] of ["下载客户端包", "导出玩家套件"].entries()) {
      press(label);
      await waitFor(() => expect(postMessage).toHaveBeenCalledTimes(i + 1));
      expect(postMessage.mock.calls[i]).toEqual([{ instanceId: instance.id, versionId: plan.versionId,
        referenceVersions: versions.join(",") }]);
      await waitFor(() => expect(button(label)).toBeEnabled());
    }
    press("清除补充来源");
    expect(screen.queryByText("Moon")).toBeNull();
    expect(button("分享给玩家")).toBeEnabled();
    expect(calls).toHaveLength(1);
  });

  it("after a missing source, explicitly requests the same checked versions and If-Match for browser downloads", async () => {
    const blob = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    vi.stubGlobal("URL", class extends URL {
      static createObjectURL = vi.fn(() => "blob:public");
      static revokeObjectURL = vi.fn();
    });
    const payload = new Uint8Array([80, 75, 3, 4, ...Array(36).fill(0)]);
    const requests: Array<[string, RequestInit]> = [];
    await mount(async (url, init) => {
      requests.push([url, init]);
      if (url.endsWith(context)) return json({ ready: false, code: "SOURCE", message: "需要公开版本" });
      if (url.endsWith("/reference")) return json(plan);
      return new Response(payload, { headers: { etag: '"' + plan.versionId + '"', "x-blockisle-sha256": hash(payload, "sha256"),
        "content-type": "application/zip", "content-length": "40",
        "content-disposition": 'attachment; filename="blockisle-' + instance.id + '.mrpack"' } });
    });
    press("下载客户端包");
    const input = await screen.findByLabelText(/Modrinth 版本编号或版本链接/);
    expect(requests).toHaveLength(1);
    expect(requests[0]![1].method).toBe("GET");
    fireEvent.change(input, { target: { value: "v0000001" } });
    press("核对补充来源");
    await screen.findByText("已匹配 1 个手动放入的模组");
    expect(blob).not.toHaveBeenCalled();
    press("下载客户端包");
    await waitFor(() => expect(blob).toHaveBeenCalledOnce());
    expect(requests).toHaveLength(3);
    const [url, init] = requests[2]!;
    expect(url.endsWith(context + "/reference/download")).toBe(true);
    expect(init.body).toBe(requests[1]![1].body);
    expect(init.method).toBe("POST");
    expect(new Headers(init.headers).get("If-Match")).toBe('"' + plan.versionId + '"');
    expect(new Headers(init.headers).get("Content-Type")).toBe("application/json");
  });

  it("retains the draft after a failed recheck until the user clears it, but invalidates the old download", async () => {
    let calls = 0;
    await mount(async () => {
      calls += 1;
      return calls === 1 ? json(plan) : json({ ready: false, code: "NETWORK", message: "请重试" });
    });
    const input = await open();
    fireEvent.change(screen.getByLabelText("选择来源清单"), { target: { files: [previous()] } });
    await screen.findByText("已读取 1 个版本");
    fireEvent.change(input, { target: { value: "v0000002" } });
    press("核对补充来源");
    await screen.findByText("已匹配 1 个手动放入的模组");
    expect(input).not.toBeVisible();
    expect(button("导出玩家套件")).toBeEnabled();
    press("重新检查");
    await screen.findByText("请重试");
    expect(input).toBeVisible();
    expect(input).toHaveValue("v0000002");
    expect(screen.getByText("已读取 1 个版本")).toBeVisible();
    expect(button("导出玩家套件")).toBeDisabled();
    expect(button("下载客户端包")).toBeDisabled();
    press("清除补充来源");
    expect(await open()).toHaveValue("");
    expect(screen.queryByText("已读取 1 个版本")).toBeNull();
    expect(calls).toBe(2);
  });

  it("drops cancelled replies and refuses to reuse an old backend or unchecked plan", async () => {
    let complete!: (response: Response) => void;
    const pending = new Promise<Response>(r => { complete = r; });
    const { detail } = await mount(async () => pending);
    const input = await open();
    fireEvent.change(input, { target: { value: "v0000001" } });
    press("核对补充来源");
    press("中止核对");
    await act(async () => { complete(json(plan)); await pending; });
    expect(button("下载客户端包")).toBeDisabled();
    expect(screen.queryByText(/已匹配 1 个手动/)).toBeNull();
    await expect(saveClientPack(detail, new AbortController().signal, undefined, undefined, versions)).rejects.toThrow(/先核对/);
    await expect(checkClientPack(detail, new AbortController().signal, ["v0000001", "v0000001"])).rejects.toThrow(/版本编号/);
  });
});

const sharePath = "/api/v1/instances/" + instance.id + "/pack-shares";
const generated = "BP1" + "-ABCD".repeat(6);
function issue(versionId = plan.versionId) {
  const createdAtMs = Date.now();
  return json({ code: generated, item: {
    id: "b".repeat(32), versionId, sha256: "c".repeat(64), createdAtMs, expiresAtMs: createdAtMs + 900000, size: 1024,
  } });
}
async function reviewAndOpen() {
  const input = await open();
  fireEvent.change(input, { target: { value: versions.join(" ") } });
  expect(screen.queryByText("分享给玩家")).toBeNull();
  press("核对补充来源");
  await screen.findByText("已匹配 1 个手动放入的模组");
  press("分享给玩家");
  await screen.findByText("暂无有效分享。");
}

it("issues only after an explicit confirmation and shares the reviewed reference version", async () => {
  const calls: { path: string; init: RequestInit }[] = [];
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  await mount(async (path, init) => {
    calls.push({ path, init });
    if (path.endsWith(context + "/reference")) return json(plan);
    if (init.method === "GET") return json({ items: [] });
    return issue();
  }, true, true);
  await reviewAndOpen();
  expect(calls.map(c => c.path)).toEqual(["/api/v1" + context + "/reference", sharePath]);
  expect(screen.getByText(/将重新核对 2 个补充版本编号/)).toBeVisible();
  expect(screen.getByRole("dialog")).not.toHaveTextContent(/v0000002/);
  press("确认生成领取码");
  await screen.findByText(generated);
  expect(calls).toHaveLength(3);
  expect(calls[2]!.path).toBe(sharePath + "/reference");
  expect(calls[2]!.init).toMatchObject({ method: "POST", redirect: "error", mode: "same-origin", cache: "no-store" });
  expect(JSON.parse(String(calls[2]!.init.body))).toEqual({ versions, confirm: true, versionId: plan.versionId });
  press("复制领取说明");
  await screen.findByText("已复制领取说明");
  expect(writeText.mock.calls[0]![0]).not.toMatch(/v000000|BP1|test-session|89832e22/);
  press("关闭");
  press("更换来源");
  expect(screen.queryByText("分享给玩家")).toBeNull();
  expect(screen.queryByText(generated)).toBeNull();
});

it("a stale version must be reviewed again with the same references and confirmed before a second attempt", async () => {
  const next = "d".repeat(64);
  const checks: unknown[] = [], submissions: unknown[] = [];
  await mount(async (path, init) => {
    if (path.endsWith(context + "/reference")) {
      checks.push(JSON.parse(String(init.body)));
      return json(checks.length === 1 ? plan : { ...plan, versionId: next });
    }
    if (init.method === "GET") return json({ items: [] });
    expect(path).toBe(sharePath + "/reference");
    submissions.push(JSON.parse(String(init.body)));
    return submissions.length === 1 ? new Response(JSON.stringify({ error: {
      code: "CONFLICT", message: "sensitive info",
    } }), { status: 409 }) : issue(next);
  }, true, true);
  await reviewAndOpen();
  press("确认生成领取码");
  await screen.findByText(/请重新核对清单/);
  expect(screen.getByRole("dialog")).not.toHaveTextContent("sensitive info");
  expect(screen.queryByText("确认生成领取码")).toBeNull();
  expect(checks).toEqual([{ versions }]);
  press("核对清单");
  await screen.findByText(next.slice(0, 12));
  expect(checks).toEqual([{ versions }, { versions }]);
  expect(submissions).toHaveLength(1);
  press("确认生成领取码");
  await screen.findByText(generated);
  expect(submissions).toEqual([plan.versionId, next].map(versionId => ({ confirm: true, versions, versionId })));
});

it("aborts an in-flight reference grant on a capability change and does not surface a late code", async () => {
  let resolve!: (value: Response) => void;
  const delayed = new Promise<Response>(r => { resolve = r; });
  const signals: AbortSignal[] = [];
  const { rerender, detail, api } = await mount(async (path, init) => {
    if (path.endsWith(context + "/reference")) return json(plan);
    if (init.method === "GET") return json({ items: [] });
    signals.push(init.signal!);
    return delayed;
  }, true, true);
  await reviewAndOpen();
  press("确认生成领取码");
  await waitFor(() => expect(signals).toHaveLength(1));
  rerender(<ClientPack instance={detail} kit reference shareApi={api} />);
  expect(signals[0]!.aborted).toBe(true);
  await act(async () => { resolve(issue()); });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByText(generated)).toBeNull();
  expect(screen.queryByText(/已匹配 1 个/)).toBeNull();
});

it("rejects malformed reference lists without making a request and never falls back to an unreviewed grant", async () => {
  const fetchImpl = vi.fn().mockRejectedValue(new TypeError("offline"));
  const api = new ApiClient({ fetchImpl, retries: 4 });
  const signal = new AbortController().signal;
  for (const bad of [[], new Array<string>(1), versions.concat(versions), ["abcdefg!"], ["./path.jar"],
    Array.from({ length: 513 }, (_, i) => String(i).padStart(8, "0"))]) {
    await expect(api.createPackShare(instance.id, plan.versionId, signal, bad)).rejects.toThrow();
  }
  expect(fetchImpl).not.toHaveBeenCalled();
  const withExtra = Object.assign([...versions], { toJSON() { return "private"; } });
  await expect(api.createPackShare(instance.id, plan.versionId, signal, withExtra)).rejects.toThrow();
  expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(sharePath + "/reference", expect.objectContaining({
    method: "POST", body: JSON.stringify({ versionId: plan.versionId, confirm: true, versions }), signal,
  }));
});
