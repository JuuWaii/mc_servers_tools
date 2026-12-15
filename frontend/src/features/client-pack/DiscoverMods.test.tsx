import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ApiClient } from "../../api/client";
import type { InstanceDetail } from "../../api/types";
import { ClientPack } from "./ClientPack";

const instance = { id: "aa290c49-d8c2-4fcc-93fe-a015fb928a5a", core: { type: "fabric" }, mcVersion: "1.21.4" } as InstanceDetail;
const snapshot = "a".repeat(64);
const preview = { action: "preview" };
const lookup = { action: "lookup", snapshot, consent: true };
const two = { count: 2, snapshot };
const id = "AY6322v3";
const found = { count: 2, versions: [id], unmatched: 1 };
const next = { ready: true, dependencies: { minecraft: "1.21.4", "fabric-loader": "0.16.14" }, versionId: "d".repeat(64),
  excluded: 0, downloadBytes: 100, referenceMatches: 2, mods: [{ project: "ABCD1234", title: "Tide", version: id, client: "required" }] };
const reply = (discovery: unknown) => Response.json({ discovery });
const button = (name: string) => screen.getByRole("button", { name });
const press = (name: string) => fireEvent.click(button(name));
const scan = "在本机扫描";
const send = "发送 2 个摘要并查询";
const apply = "填入识别到的编号";
const review = "核对补充来源";

async function mount(get: (call: number, signal: AbortSignal) => Response | Promise<Response>, local = true) {
  const calls: { url: string; body: unknown; init: RequestInit }[] = [];
  const api = new ApiClient({ tokenProvider: () => "local-session", fetchImpl: async (url, init) => {
    if (String(url).endsWith(instance.id)) return Response.json({ instance });
    calls.push({ url: String(url), body: JSON.parse(String(init!.body)), init: init! });
    if (String(url).endsWith("/reference")) return Response.json(next);
    return get(calls.length, init!.signal!);
  } });
  const detail = (await api.getInstance(instance.id)).instance;
  const view = render(<ClientPack instance={detail} reference discoveryApi={local ? api : undefined} />);
  press("手动放入过模组？补充来源");
  const editor = await screen.findByLabelText(/Modrinth 版本编号或版本链接/);
  return { ...view, editor, calls, detail, api };
}

describe("手动模组识别", () => {
  it("sends no digest request until the exact scan has been confirmed", async () => {
    const { editor, calls } = await mount(n => reply(n <= 2 ? two : found));
    expect(calls).toEqual([]);
    fireEvent.change(editor, { target: { value: "v0000001 " + id } });
    press(scan);
    await screen.findByText(/发现 2 个/);
    expect(button(send)).toHaveAccessibleDescription(/SHA-512.*可能据此识别/);
    expect(calls.map(c => c.body)).toEqual([preview]);
    press("暂不发送");
    expect(screen.queryByRole("button", { name: send })).toBeNull();
    press(scan);
    fireEvent.click(await screen.findByRole("button", { name: send }));
    await screen.findByText(/另有 1 个未识别/);
    expect(calls.map(c => c.body)).toEqual([preview, preview, lookup]);
    for (const call of calls) {
      expect(call.url).toBe("/api/v1/instances/" + instance.id + "/client-pack/discover");
      expect(call.init).toMatchObject({ method: "POST", cache: "no-store", redirect: "error", mode: "same-origin", credentials: "omit" });
    }
    expect(screen.getByText(/未识别的文件仍需/)).toBeVisible();
    press(apply);
    expect(screen.getByText(/另有 1 个模组需要用旧包/)).toBeVisible();
    expect(editor).toHaveValue("v0000001 " + id);
    expect(screen.getByText(/查看将用于核对的 2 个/)).toBeInTheDocument();
    expect(calls).toHaveLength(3);
    press(review);
    await screen.findByText("已匹配 2 个手动放入的模组");
    expect(calls.map(c => c.body)).toEqual([preview, preview, lookup, { versions: [id, "v0000001"] }]);
    expect(calls.at(-1)?.url).toMatch(/\/reference$/);
    expect(screen.queryByText(snapshot)).toBeNull();
    press("更换来源");
    press("移除识别结果");
    expect(editor).toHaveValue("v0000001 " + id);
    expect(calls).toHaveLength(4);
  });

  it("does not expose discovery with only the legacy capability", async () => {
    const { calls } = await mount(() => reply(two), false);
    expect(screen.queryByRole("button", { name: scan })).toBeNull();
    expect(button("从旧包读取编号")).toBeEnabled();
    expect(calls).toHaveLength(0);
  });

  it("keeps missing and unknown files out of a review", async () => {
    const { calls } = await mount(n => reply(n === 1 ? { count: 0, snapshot } : n === 2 ? two : { count: 2, versions: [], unmatched: 2 }));
    press(scan);
    await screen.findByText(/没有需要补充来源/);
    expect(screen.queryByText(send)).toBeNull();
    press("重新扫描");
    fireEvent.click(await screen.findByRole("button", { name: send }));
    await screen.findByText(/找到 0 个/);
    expect(screen.queryByText(apply)).toBeNull();
    expect(button(review)).toBeDisabled();
    expect(calls.map(c => c.body)).toEqual([preview, preview, lookup]);
  });

  it.each([
    { count: 513, snapshot }, { count: 2, snapshot: "not-a-proof" }, { count: -1, snapshot },
  ])("refuses an invalid local preview %#", async value => {
    const { calls } = await mount(() => reply(value));
    press(scan);
    await screen.findByText(/未能读取模组清单/);
    expect(screen.queryByText(send)).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it.each([
    { ...found, versions: ["private.jar"] }, { ...found, versions: [id, id], unmatched: 0 },
    { ...found, unmatched: 0 }, { count: 1, versions: [id], unmatched: 0 },
  ])("rejects invalid and mismatched online matches %#", async data => {
    const { calls } = await mount(n => reply(n === 1 ? two : data));
    press(scan);
    fireEvent.click(await screen.findByRole("button", { name: send }));
    await screen.findByText(/没有收到可核对/);
    expect(screen.queryByText(/private\.jar/)).toBeNull();
    expect(screen.queryByText(apply)).toBeNull();
    expect(button(review)).toBeDisabled();
    expect(calls).toHaveLength(2);
  });

  it("does not submit twice, cancels an active request and drops late results", async () => {
    let release!: (value: Response) => void;
    const { calls, editor } = await mount(n => n === 1 ? reply(two) : new Promise<Response>(resolve => { release = resolve; }));
    press(scan);
    fireEvent.click(await screen.findByRole("button", { name: send }));
    expect(editor).toBeDisabled();
    expect(button(review)).toBeDisabled();
    press("中止查询");
    expect(calls[1]?.init.signal?.aborted).toBe(true);
    await act(async () => release(reply(found)));
    expect(editor).toBeEnabled();
    expect(button(scan)).toBeEnabled();
    expect(screen.queryByText(apply)).toBeNull();
    expect(calls).toHaveLength(2);
  });

  it("clears in-flight work when the instance changes", async () => {
    const { calls, detail, api, rerender } = await mount(() => new Promise(() => {}));
    press(scan);
    rerender(<ClientPack instance={{ ...detail, id: "another" }} reference discoveryApi={api} />);
    expect(calls[0]?.init.signal?.aborted).toBe(true);
    expect(screen.queryByRole("button", { name: scan })).toBeNull();
  });

  it("offers a local repair based on a recognized code without showing an upstream message", async () => {
    await mount(() => Response.json({ error: { code: "CONFLICT", details: { code: "SIDE" },
      message: "private.jar" } }, { status: 409 }));
    press(scan);
    expect(await screen.findByRole("alert")).toHaveTextContent(/检查 JAR 是否完整/);
    expect(screen.queryByText(/private\.jar/)).toBeNull();
    expect(button("重新扫描")).toBeEnabled();
  });

  it("never automatically retries disclosure on failure", async () => {
    const { calls } = await mount(n => n === 1 ? reply(two) :
      Response.json({ error: { code: "CHANGED", message: "private.jar" } }, { status: 409 }));
    press(scan);
    fireEvent.click(await screen.findByRole("button", { name: send }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/清单已变化/));
    expect(screen.queryByText(/private\.jar/)).toBeNull();
    expect(button("重新扫描")).toBeEnabled();
    expect(calls.map(c => c.body)).toEqual([preview, lookup]);
  });
});
