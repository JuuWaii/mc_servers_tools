import { createHash, webcrypto } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiClient } from "./client";
import { saveClientKit, saveClientPack } from "./client-pack";

const id = "00000000-aaaa-4444-8888-cccccccccccc";
const endpoint = "/api/v1/instances/" + id;
const version = "abcdef0123456789".repeat(4);
const max = 8 * 1024 * 1024;
const signal = () => new AbortController().signal;
function bytes(size = 64) {
  const data = new Uint8Array(size);
  data.set([80, 75, 3, 4]);
  return data;
}
function headers(data: Uint8Array) {
  return {
    "content-length": String(data.length), "content-type": "application/zip",
    "content-disposition": 'attachment; filename="blockisle-kit-' + id + '.zip"',
    etag: '"' + version + '"', "x-blockisle-sha256": createHash("sha256").update(data).digest("hex"),
  };
}
function kit(data = bytes(), changes: Record<string, string> = {}) {
  return new Response(data, { headers: { ...headers(data), ...changes } });
}

async function session(send: () => Promise<Response> = async () => kit(), token = "synthetic", detailId = id) {
  const request = vi.fn((_url: string, _init?: RequestInit) => send());
  const api = new ApiClient({
    tokenProvider: () => token,
    fetchImpl: async (url, init) => url === endpoint
      ? Response.json({ instance: { id: detailId, name: "PRIVATE" } })
      : request(String(url), init),
  });
  return { request, instance: (await api.getInstance(id)).instance };
}

const click = vi.fn(function (this: HTMLAnchorElement) { return this.download; });
const create = vi.fn((_blob: Blob) => "blob:synthetic");
const revoke = vi.fn();
beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = create;
    static revokeObjectURL = revoke;
  });
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(click);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("player kit downloads", () => {
  it("requests the two-page kit only with a checked manifest and sends references only on its dedicated endpoint", async () => {
    const { instance, request } = await session();
    await expect(saveClientKit(instance, signal(), undefined, undefined, undefined, true)).rejects.toThrow(/核对/);
    expect(request).not.toHaveBeenCalled();
    await saveClientKit(instance, signal(), version, undefined, undefined, true);
    await saveClientKit(instance, signal(), version, undefined, ["AAbb0011"], true);
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      endpoint + "/client-pack/kit-mods", endpoint + "/client-pack/reference/kit-mods",
    ]);
    const [, direct] = request.mock.calls[0]!, [, extra] = request.mock.calls[1]!;
    expect(direct).toMatchObject({ method: "GET", redirect: "error", cache: "no-store" });
    expect(direct?.body).toBeUndefined();
    expect(extra).toMatchObject({ method: "POST", body: JSON.stringify({ versions: ["AAbb0011"] }) });
    for (const init of [direct, extra]) expect(init?.headers).toMatchObject({
      "If-Match": '"' + version + '"', Authorization: "Bearer synthetic",
    });
    expect(click.mock.results.map(t => t.value)).toEqual(Array(2).fill("BlockIsle-kit-mods-abcdef012345.zip"));
  });

  it("never silently substitutes the old kit when a download page cannot be supplied", async () => {
    const { instance, request } = await session(async () => new Response("PRIVATE", { status: 503 }));
    await expect(saveClientKit(instance, signal(), version, undefined, undefined, true)).rejects.toThrow(/取消勾选/);
    expect(request).toHaveBeenCalledTimes(1);
    expect(click).not.toHaveBeenCalled();
    const postMessage = vi.fn(async () => ({ state: "saved" }));
    vi.stubGlobal("webkit", { messageHandlers: { saveClientKit: { postMessage } } });
    await saveClientKit(instance, signal(), version, undefined, ["AAbb0011", "bbcc1223"], true);
    expect(postMessage).toHaveBeenCalledWith({ instanceId: id, versionId: version, downloadPage: "mods", referenceVersions: "AAbb0011,bbcc1223" });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("binds the exact endpoint and validator to the originating session and exports only the short version", async () => {
    vi.useFakeTimers();
    const first = await session();
    const other = await session(undefined, "second-session");
    const abort = signal(), stages = vi.fn();
    await expect(saveClientKit(first.instance, abort, version, stages)).resolves.toMatch(/已发起下载/);
    expect(first.request.mock.calls).toEqual([[endpoint + "/client-pack/kit", {
      method: "GET", cache: "no-store", redirect: "error", signal: abort,
      headers: { Authorization: "Bearer synthetic", "If-Match": '"' + version + '"' },
    }]]);
    expect(other.request).not.toHaveBeenCalled();
    expect(JSON.stringify(first.instance)).not.toContain("synthetic");
    expect(stages.mock.calls).toEqual([["receiving"], ["verifying"]]);
    expect(create.mock.calls[0]?.[0]).toMatchObject({ size: 64, type: "application/zip" });
    expect(click).toHaveReturnedWith("BlockIsle-kit-abcdef012345.zip");
    expect(document.querySelector('a[download]')).toBeNull();
    vi.advanceTimersByTime(30_000);
    expect(revoke).toHaveBeenCalledWith("blob:synthetic");
    await saveClientKit(other.instance, signal());
    expect(other.request.mock.calls[0]?.[1]?.headers).toEqual({ Authorization: "Bearer second-session" });
  });

  it("refuses invalid versions, unbound copies and mismatched instance details before requesting the archive", async () => {
    const { instance, request } = await session();
    await expect(saveClientKit(instance, signal(), version.toUpperCase())).rejects.toThrow(/版本无效/);
    await expect(saveClientKit({ ...instance }, signal())).rejects.toThrow(/刷新实例/);
    const other = await session(undefined, "second", "another");
    await expect(saveClientKit(other.instance, signal())).rejects.toThrow(/刷新实例/);
    expect(other.request).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it("accepts exactly 8 MiB for kits and keeps the 4 MiB bound for ordinary packs", async () => {
    const data = bytes(max);
    const { instance } = await session(async () => kit(data));
    await saveClientKit(instance, signal());
    expect(create.mock.calls[0]?.[0].size).toBe(max);
    const plain = await session(async () => kit(bytes(), {
      "content-disposition": 'attachment; filename="blockisle-' + id + '.mrpack"',
      "content-length": String(4 * 1024 * 1024 + 1),
    }));
    await expect(saveClientPack(plain.instance, signal())).rejects.toThrow(/响应无效/);
    expect(create).toHaveBeenCalledOnce();
  });

  it.each<Record<string, string>>([
    { etag: version }, { etag: '"' + "b".repeat(64) + '"' }, { "x-blockisle-sha256": "c".repeat(64) },
    { "x-blockisle-sha256": "" }, { "content-length": "63" }, { "content-length": "65" },
    { "content-length": "64.0" }, { "content-length": "29" }, { "content-length": String(max + 1) },
    { "content-type": "text/html" }, { "content-encoding": "gzip" },
    { "content-disposition": 'attachment; filename="blockisle-kit-PRIVATE.zip"' },
    { "content-disposition": 'attachment; filename="blockisle-' + id + '.mrpack"' },
  ])("rejects invalid download metadata or body %j", async changes => {
    const { instance } = await session(async () => kit(bytes(), changes));
    await expect(saveClientKit(instance, signal(), version)).rejects.toThrow(/已变更|校验失败|响应无效|下载不完整/);
    expect(create).not.toHaveBeenCalled();
  });

  it("checks ZIP signature and cancels a stream as soon as it exceeds the declared length", async () => {
    const invalid = await session(async () => kit(new Uint8Array(64)));
    await expect(saveClientKit(invalid.instance, signal())).rejects.toThrow(/下载不完整/);
    const cancel = vi.fn();
    const stream = new ReadableStream({ start(controller) { controller.enqueue(bytes(65)); }, cancel });
    const { instance } = await session(async () => new Response(stream, { headers: headers(bytes()) }));
    await expect(saveClientKit(instance, signal())).rejects.toThrow(/下载不完整/);
    expect(cancel).toHaveBeenCalledOnce();
    expect(create).not.toHaveBeenCalled();
  });

  it.each([401, 403, 404, 409, 412, 500])("sanitizes HTTP %d without retries or saving", async status => {
    const { instance, request } = await session(async () => Response.json({
      error: { code: "PRIVATE", message: "/PRIVATE/session" },
    }, { status }));
    const error = await saveClientKit(instance, signal()).catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).not.toContain("PRIVATE");
    if (status === 401 || status === 403) expect(String(error)).toContain("登录");
    if (status === 409 || status === 412) expect(String(error)).toContain("已变更");
    expect(request).toHaveBeenCalledOnce();
    expect(create).not.toHaveBeenCalled();
  });

  it("discards fetch diagnostics and treats caller cancellation separately", async () => {
    const { instance, request } = await session(async () => { throw new Error("PRIVATE/session"); });
    const controller = new AbortController();
    controller.abort("PRIVATE");
    await expect(saveClientKit(instance, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(request).not.toHaveBeenCalled();
    await expect(saveClientKit(instance, signal())).rejects.toThrow(/^玩家套件下载失败[^/]*。$/);
    expect(create).not.toHaveBeenCalled();
  });

  it("aborts a stalled response stream and discards a late digest", async () => {
    const stop = new AbortController();
    const cancel = vi.fn();
    const stream = new ReadableStream({ cancel });
    const stalled = await session(async () => new Response(stream, { headers: headers(bytes()) }));
    const pending = saveClientKit(stalled.instance, stop.signal);
    await vi.waitFor(() => expect(stream.locked).toBe(true));
    stop.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(cancel).toHaveBeenCalledOnce();
    const controller = new AbortController();
    const { instance } = await session();
    const digest = vi.fn(async () => {
      controller.abort("PRIVATE");
      return Uint8Array.from(createHash("sha256").update(bytes()).digest()).buffer;
    });
    vi.stubGlobal("crypto", { subtle: { digest } });
    await expect(saveClientKit(instance, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(digest).toHaveBeenCalledOnce();
    expect(create).not.toHaveBeenCalled();
  });
});

describe("player kit desktop bridge", () => {
  it.each(["saved", "cancelled"])("uses only the new native bridge, with native result %s", async state => {
    const { instance, request } = await session();
    const postMessage = vi.fn(async () => ({ state })), ordinary = vi.fn();
    vi.stubGlobal("webkit", { messageHandlers: { saveClientKit: { postMessage }, saveClientPack: { postMessage: ordinary } } });
    const stages = vi.fn();
    const pinned = state === "saved" ? version : undefined;
    const message = await saveClientKit(instance, signal(), pinned, stages);
    expect(message).toBe(state === "saved" ? "玩家套件已保存。" : "已取消保存。");
    expect(stages.mock.calls).toEqual([["native"]]);
    expect(postMessage.mock.calls).toEqual([[pinned ? { instanceId: id, versionId: pinned } : { instanceId: id }]]);
    expect(ordinary).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it("never falls back on an old desktop or on ambiguous replies", async () => {
    const { instance, request } = await session();
    const old = vi.fn();
    vi.stubGlobal("webkit", { messageHandlers: { saveClientPack: { postMessage: old } } });
    await expect(saveClientKit(instance, signal())).rejects.toThrow(/更新桌面应用/);
    const postMessage = vi.fn().mockRejectedValueOnce(new Error("PRIVATE"))
      .mockResolvedValueOnce(null).mockResolvedValueOnce({ state: "unknown" })
      .mockResolvedValueOnce({ state: "error", reason: "CLIENT_PACK_EXTENSION" })
      .mockResolvedValueOnce({ state: "error", reason: "CLIENT_PACK_CHANGED" });
    vi.stubGlobal("webkit", { messageHandlers: { saveClientKit: { postMessage } } });
    for (const message of [/无法确认保存结果/, /无法确认保存结果/, /无法确认保存结果/, /\.zip/, /已变更/]) {
      await expect(saveClientKit(instance, signal())).rejects.toThrow(message);
    }
    expect(old).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });
});
