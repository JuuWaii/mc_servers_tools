import { createHash, webcrypto } from "node:crypto";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { requestPack } from "../player-download/claim";
import { receiptRoute } from "./ReceiveLink";
import { ReceivePage } from "./ReceivePage";
import { redeem } from "./receive";
import { normalizeCode, fetchPack } from "./transport";

const code = "BP1-0123-4567-89AB-CDEF-0123-4567";
const version = "b1".repeat(32);
const name = "BlockIsle-client-" + version.slice(0, 12) + ".mrpack";
const data = new Uint8Array(64);
data.set([80, 75, 3, 4]);
const digest = createHash("sha256").update(data).digest("hex");
const headers = {
  "content-type": "application/zip", "content-disposition": 'attachment; filename="' + name + '"',
  "content-length": String(data.length), "cache-control": "no-store", etag: '"' + version + '"',
  "x-blockisle-sha256": digest,
};
const response = () => new Response(data, { headers });
const send = vi.fn<typeof fetch>();
const create = vi.fn(() => "blob:temporary");
const revoke = vi.fn();
const terminate = vi.fn();
class GuestWorker {
  onmessage?: (event: { data: Awaited<ReturnType<typeof fetchPack>> }) => void;
  postMessage(code: string) {
    void fetchPack(code).then(data => this.onmessage?.({ data }));
  }
  terminate = terminate;
}
function pendingResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>(done => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  history.replaceState(null, "", "/app/#get-pack");
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("fetch", send.mockReset());
  terminate.mockClear();
  vi.stubGlobal("Worker", GuestWorker);
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = create.mockClear();
    static revokeObjectURL = revoke.mockClear();
  });
});

afterEach(() => {
  history.replaceState(null, "", "/");
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const input = () => screen.getByLabelText(/一次性领取码/);
function submit(text = code) {
  fireEvent.change(input(), { target: { value: text } });
  fireEvent.click(screen.getByRole("button", { name: "领取并下载" }));
}

it("只用固定地址进入专用领取页，不转发粘错的参数、片段或查询码", () => {
  const page = "/app/player-receive.html#get-pack";
  expect(receiptRoute({ pathname: "/app/", search: "", hash: "#get-pack" })).toBe(page);
  expect(receiptRoute({ pathname: "/", search: "", hash: "#get-pack" })).toBe(page.slice(4));
  for (const [search, hash] of [["?" + code, "#get-pack"], ["", "#get-pack?code=" + code], ["?x", "#" + code]] as const) {
    expect(receiptRoute({ pathname: "/app/" + code, search, hash })).toBe(page + "-ignored");
  }
});

it("领取页切换片段清除副本，不进入控制台或从新地址读取凭据", async () => {
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  send.mockResolvedValueOnce(response());
  history.replaceState(null, "", "/app/player-receive.html#get-pack");
  render(<ReceivePage />);
  submit();
  await screen.findByRole("button", { name: "再次保存" });
  history.replaceState(null, "", "#watch?" + code);
  fireEvent(window, new Event("hashchange"));
  expect(location.hash).toBe("#get-pack");
  expect(input()).toHaveValue("");
  expect(screen.getByRole("alert")).toHaveTextContent("忽略");
  expect(revoke).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledOnce();
});

it("仅接受有 BP1 前缀的完整领取码，不提取链接、登录令牌或文字中的码", async () => {
  expect(normalizeCode(" bp1 0123-4567 89ab cdef-0123 4567 ")).toBe(code);
  expect(normalizeCode(code.replaceAll("-", ""))).toBe(code);
  for (const value of ["a".repeat(64), "https://example.test/" + code, code + "\n", code + " ".repeat(32),
    "Bearer " + code, code + "0", code.slice(1), "BＰ1" + code.slice(3)]) {
    expect(normalizeCode(value)).toBeNull();
  }
  render(<ReceivePage />);
  submit("a".repeat(64));
  expect(await screen.findByRole("alert")).toHaveTextContent("BP1");
  expect(input()).toHaveValue("");
  expect(send).not.toHaveBeenCalled();
});

it("手动键盘提交一次，不读凭据，不重定向；保存失败可再次保存且离开立即回收", async () => {
  const user = userEvent.setup();
  const read = vi.spyOn(Storage.prototype, "getItem");
  const write = vi.spyOn(Storage.prototype, "setItem");
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementationOnce(() => { throw new Error(code); })
    .mockImplementation(() => {});
  const request = pendingResponse();
  send.mockReturnValueOnce(request.promise);
  const page = render(<ReceivePage />);
  expect(send).not.toHaveBeenCalled();
  await user.tab();
  expect(input()).toHaveFocus();
  await user.type(input(), code.toLowerCase() + "{Enter}");
  expect(input()).toHaveValue("");
  fireEvent.submit(input().closest("form")!);
  expect(send).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledWith(location.origin + "/api/v1/pack-shares/redeem", {
    method: "POST", mode: "same-origin", cache: "no-store", credentials: "omit", redirect: "error",
    referrer: location.origin + "/", referrerPolicy: "same-origin", headers: { "Content-Type": "application/json", Accept: "application/zip" },
    body: JSON.stringify({ code }),
  });
  request.resolve(response());
  expect(await screen.findByRole("alert")).toHaveTextContent("再次保存");
  expect(screen.getByText(/文件已通过/)).toHaveFocus();
  expect(document.body.textContent).not.toContain(code);
  expect(location.href).not.toContain(code);
  await user.click(screen.getByRole("button", { name: "再次保存" }));
  expect(click).toHaveBeenCalledTimes(2);
  expect(click.mock.instances[1]).toHaveProperty("download", name);
  expect(create).toHaveBeenCalledOnce();
  expect(terminate).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledOnce();
  expect(read).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  page.unmount();
  expect(revoke).toHaveBeenCalledWith("blob:temporary");
});

it.each(["embedded", "apple-webview", "insecure", "no-crypto", "no-download", "no-worker"])("不具备接收能力时不兑换 %s", async mode => {
  if (mode === "embedded") vi.stubGlobal("webkit", { messageHandlers: { saveClientPack: { postMessage: vi.fn() } } });
  if (mode === "apple-webview") vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Macintosh AppleWebKit/605.1.15");
  if (mode === "insecure") vi.stubGlobal("isSecureContext", false);
  if (mode === "no-crypto") vi.stubGlobal("crypto", {});
  if (mode === "no-worker") vi.stubGlobal("Worker", undefined);
  if (mode === "no-download") vi.stubGlobal("URL", class extends URL { static createObjectURL = undefined as never; });
  render(<ReceivePage />);
  expect(screen.getByRole("alert")).toBeVisible();
  expect(screen.queryByLabelText(/领取码/)).toBeNull();
  await redeem(code, new AbortController().signal);
  expect(send).not.toHaveBeenCalled();
});

it("不从地址读取码，跟随系统深浅色，离开时还原原有主题和标题", () => {
  history.replaceState(null, "", "/app/?code=" + code + "#get-pack?code=" + code);
  const title = document.title;
  const root = document.documentElement;
  const previous = root.dataset.theme;
  const dark = { matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() };
  vi.stubGlobal("matchMedia", () => dark);
  const view = render(<ReceivePage />);
  expect(location.href).toBe(location.origin + "/app/#get-pack");
  expect(input()).toHaveValue("");
  expect(send).not.toHaveBeenCalled();
  expect(root.dataset.theme).toBe("dark");
  dark.matches = false;
  dark.addEventListener.mock.calls[0]![1]();
  expect(root.dataset.theme).toBe("light");
  view.unmount();
  expect(root.dataset.theme).toBe(previous);
  expect(document.title).toBe(title);
});

it.each([404, 429, 500, 302, 206])("错误只展示固定说明，拒绝回显服务端内容 %s", async status => {
  send.mockResolvedValueOnce(new Response(code, { status }));
  render(<ReceivePage />);
  submit();
  expect(await screen.findByRole("alert")).toHaveTextContent(status === 404 ? "无效" : status === 429 ? "频繁" : "可能已使用");
  expect(document.body.textContent).not.toContain(code);
  expect(input()).toHaveValue("");
  expect(create).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledOnce();
});

it("拒绝缺失、越界、错误或相互不符的响应头，以及截断、超长和伪造的文件", async () => {
  for (const patch of [
    { "content-type": "text/html" }, { "content-encoding": "gzip" }, { "cache-control": "public" },
    { "content-length": "0" }, { "content-length": "4194305" }, { "content-length": "64.0" },
    { "content-length": "63" }, { "content-length": "65" }, { etag: version }, { etag: '"' + "c".repeat(64) + '"' },
    { "x-blockisle-sha256": "f".repeat(64) }, { "x-blockisle-sha256": digest.toUpperCase() },
    { "content-disposition": 'attachment; filename="../evil.mrpack"' },
  ]) {
    const h = new Headers(headers);
    for (const [key, value] of Object.entries(patch)) h.set(key, value);
    send.mockResolvedValueOnce(new Response(data, { headers: h }));
    expect(await redeem(code, new AbortController().signal)).toHaveProperty("error");
  }
  for (const key of Object.keys(headers)) {
    const h = new Headers(headers);
    h.delete(key);
    send.mockResolvedValueOnce(new Response(data, { headers: h }));
    expect(await redeem(code, new AbortController().signal)).toHaveProperty("error");
  }
  const nonZip = new Uint8Array(data.length);
  send.mockResolvedValueOnce(new Response(nonZip, { headers: { ...headers,
    "x-blockisle-sha256": createHash("sha256").update(nonZip).digest("hex") } }));
  expect(await redeem(code, new AbortController().signal)).toHaveProperty("error");
  expect(create).not.toHaveBeenCalled();
});

it("超过声明长度立即取消流，不缓冲整个响应", async () => {
  const cancel = vi.fn();
  const body = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(65)); }, cancel });
  send.mockResolvedValueOnce(new Response(body, { headers }));
  expect(await redeem(code, new AbortController().signal)).toHaveProperty("error");
  expect(cancel).toHaveBeenCalledOnce();
});

it("允许恰好 4 MiB 的分块响应，网络异常或意外重定向时不重放", async () => {
  const payload = new Uint8Array(4 * 1024 * 1024);
  payload.set(data);
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(payload.subarray(0, 17));
      controller.enqueue(payload.subarray(17));
      controller.close();
    },
  });
  send.mockResolvedValueOnce(new Response(stream, { headers: { ...headers,
    "content-length": String(payload.length), "x-blockisle-sha256": createHash("sha256").update(payload).digest("hex") } }));
  const result = await redeem(code, new AbortController().signal);
  expect(result).toHaveProperty("file.blob.size", payload.length);
  send.mockRejectedValueOnce(new Error(code));
  const redirect = response();
  Object.defineProperty(redirect, "redirected", { value: true });
  send.mockResolvedValueOnce(redirect);
  for (let i = 0; i < 2; i++) {
    const failure = await redeem(code, new AbortController().signal);
    expect(failure).toHaveProperty("error", expect.stringContaining("可能已使用"));
    expect(JSON.stringify(failure)).not.toContain(code);
  }
  expect(send).toHaveBeenCalledTimes(3);
});

it.each(["pagehide", "cancel", "timeout", "unmount"])("中途离开或取消时忽略迟到文件 %s", async mode => {
  const request = pendingResponse();
  send.mockReturnValueOnce(request.promise);
  const page = render(<ReceivePage />);
  if (mode === "timeout") vi.useFakeTimers();
  submit();
  if (mode === "pagehide") fireEvent(window, new Event("pagehide"));
  if (mode === "cancel") fireEvent.click(screen.getByRole("button", { name: "取消领取" }));
  if (mode === "timeout") act(() => vi.advanceTimersByTime(45001));
  if (mode === "unmount") page.unmount();
  expect(terminate).toHaveBeenCalledOnce();
  await act(async () => request.resolve(response()));
  expect(create).not.toHaveBeenCalled();
  if (mode !== "unmount") expect(screen.getByRole("alert")).toHaveTextContent("可能已使用");
});

it.each(["pagehide", "clear"])("清除下载副本和对象地址 %s", async mode => {
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  send.mockResolvedValueOnce(response());
  render(<ReceivePage />);
  submit();
  await waitFor(() => expect(create).toHaveBeenCalledOnce());
  if (mode === "clear") fireEvent.click(screen.getByRole("button", { name: "清除本页副本" }));
  else fireEvent(window, new Event("pagehide"));
  expect(revoke).toHaveBeenCalledWith("blob:temporary");
  expect(input()).toHaveValue("");
  expect(screen.queryByText(name)).toBeNull();
});

async function openTools() {
  const save = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  send.mockResolvedValueOnce(response());
  render(<ReceivePage />);
  expect(document.querySelector("iframe")).toBeNull();
  submit();
  fireEvent.click(await screen.findByRole("button", { name: "用这份清单下载模组" }));
  const frame = screen.getByTitle("核对和下载玩家模组") as HTMLIFrameElement;
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts allow-downloads");
  expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
  expect(frame.src).toBe(location.origin + "/app/player-mods.html");
  expect(frame).not.toBeVisible();
  expect(save).toHaveBeenCalledOnce();
  expect(location.hash).toBe("#get-pack");
  return { save, frame };
}

function fakePort() {
  const port = {
    onmessage: null as null | ((e: MessageEvent) => void),
    close: vi.fn(),
    postMessage: vi.fn(),
    reply: (data: string) => act(() => port.onmessage?.(new MessageEvent("message", { data }))),
  };
  return port;
}

it("只向本页的隔离工具一次移交文件和固定名称，其他窗口、来源及重复握手都无效", async () => {
  const { save, frame } = await openTools();
  const port = fakePort();
  const provide = (source: Window | null, origin = "null", request = requestPack, ports = [port]) =>
    fireEvent(window, new MessageEvent("message", { origin, data: request, source, ports: ports as unknown as MessagePort[] }));
  provide(null);
  provide(window);
  provide(frame.contentWindow, location.origin);
  provide(frame.contentWindow, "null", code);
  provide(frame.contentWindow, "null", requestPack, []);
  provide(frame.contentWindow, "null", requestPack, [port, port]);
  expect(port.postMessage).not.toHaveBeenCalled();
  provide(frame.contentWindow);
  provide(frame.contentWindow);
  await waitFor(() => expect(port.postMessage).toHaveBeenCalledOnce());
  const [payload, transfers] = port.postMessage.mock.calls[0]!;
  expect(Object.keys(payload).sort()).toEqual(["bytes", "name"]);
  expect(payload.name).toBe(name);
  expect(new Uint8Array(payload.bytes)).toEqual(data);
  expect(transfers).toEqual([payload.bytes]);
  port.reply("loaded");
  expect(frame).toBeVisible();
  port.reply("pending");
  const back = screen.getByRole("button", { name: "返回领取结果" });
  fireEvent.click(back);
  expect(screen.getByRole("button", { name: "留在下载页" })).toHaveFocus();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(frame).toBeVisible();
  expect(port.close).not.toHaveBeenCalled();
  fireEvent.click(back);
  fireEvent.click(screen.getByRole("button", { name: "结束并返回" }));
  expect(port.close).toHaveBeenCalledOnce();
  expect(document.querySelector("iframe")).toBeNull();
  expect(screen.getByText(/文件已通过/)).toHaveFocus();
  fireEvent.click(screen.getByRole("button", { name: "再次保存" }));
  expect(save).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenCalledOnce();
  expect(document.body.textContent).not.toContain(code);
});

it("工具读取失败后保留原件，再次打开超时也无需重领", async () => {
  const { frame } = await openTools();
  const port = fakePort();
  fireEvent(window, new MessageEvent("message", { origin: "null", data: requestPack, source: frame.contentWindow,
    ports: [port as unknown as MessagePort] }));
  await waitFor(() => expect(port.postMessage).toHaveBeenCalledOnce());
  port.reply(code);
  expect(screen.getByRole("alert")).toHaveTextContent("无需重新领取");
  expect(document.body.textContent).not.toContain(code);
  expect(port.close).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "返回领取结果" }));
  vi.useFakeTimers();
  fireEvent.click(screen.getByRole("button", { name: "用这份清单下载模组" }));
  act(() => vi.advanceTimersByTime(15001));
  expect(screen.getByRole("alert")).toHaveTextContent("无需重新领取");
  fireEvent.click(screen.getByRole("button", { name: "返回领取结果" }));
  expect(screen.getByText(name)).toBeVisible();
  expect(send).toHaveBeenCalledOnce();
  expect(revoke).not.toHaveBeenCalled();
});

it("中途离开时回收隔离工具、已领取副本和任何待发消息", async () => {
  const { frame } = await openTools();
  const port = fakePort();
  fireEvent(window, new MessageEvent("message", { origin: "null", data: requestPack, source: frame.contentWindow,
    ports: [port as unknown as MessagePort] }));
  fireEvent(window, new Event("pagehide"));
  expect(port.close).toHaveBeenCalledOnce();
  expect(port.postMessage).not.toHaveBeenCalled();
  expect(document.querySelector("iframe")).toBeNull();
  expect(input()).toHaveValue("");
  expect(revoke).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledOnce();
});
