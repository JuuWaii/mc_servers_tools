import type { InstanceDetail } from "./types";
import { apiErrorFromResponse } from "./errors";

const digestPattern = /^[0-9a-f]{64}$/;

export interface ClientPlan {
  ready: true;
  dependencies: Record<string, string>;
  versionId: string;
  configuredOnly: boolean;
  referenceMatches?: number;
  imported: boolean;
  mods: {
    title: string; version: string; number?: string | null; client: "required" | "optional";
    // A pre-0.6 daemon can serve the console without the comparison fields.
    project?: string; sha512?: string; size?: number;
  }[];
  excluded: number;
  exclusions?: { title: string; version: string; reason: "modrinth" | "fabric" | "pack"; corrected: boolean }[];
  downloadBytes: number;
}

type RequestPack = (download: boolean, signal: AbortSignal, version?: string) => Promise<Response>;
type RequestKit = (signal: AbortSignal, version?: string, withMods?: boolean) => Promise<Response>;
type PackAction = "plan" | "pack" | "kit" | "kit-mods";
type RequestReference = (action: PackAction, versions: readonly string[], signal: AbortSignal, version?: string) => Promise<Response>;
class SaveError extends Error {}
export class MissingModSource extends Error {}

export function checkedVersions(versions: readonly string[]): string[] {
  const invalid = () => new SaveError("请核对 Modrinth 版本编号。");
  if (!Array.isArray(versions) || !versions.length || versions.length > 512) throw invalid();
  // Copy only validated strings. Do not serialize the caller's array or any
  // extra properties attached to it. Sparse arrays are invalid too.
  const ids: string[] = [];
  for (let i = 0; i < versions.length; i++) {
    const value = versions[i];
    if (typeof value !== "string" || !/^[A-Za-z0-9]{8}$/.test(value)) throw invalid();
    ids.push(value);
  }
  if (new Set(ids).size !== ids.length) throw invalid();
  return ids;
}

// Associate each fetched detail with its originating session, without storing
// tokens on the instance, adding serializable fields or sharing across panels.
const requests = new WeakMap<InstanceDetail, { pack: RequestPack; kit?: RequestKit; reference?: RequestReference }>();
export function bindClientPack(instance: InstanceDetail, pack: RequestPack, kit?: RequestKit, reference?: RequestReference) {
  requests.set(instance, { pack, kit, reference });
}

async function request(instance: InstanceDetail, action: PackAction, signal: AbortSignal, version?: string, versions?: readonly string[]) {
  const send = requests.get(instance);
  if (!send) throw new SaveError("请刷新实例详情，再检查客户端包。");
  const kit = action === "kit" || action === "kit-mods";
  const response = versions !== undefined
    ? await send.reference?.(action, checkedVersions(versions), signal, version)
    : kit ? await send.kit?.(signal, version, action === "kit-mods") : await send.pack(action === "pack", signal, version);
  if (!response) throw new SaveError("请更新管理器并重新打开实例。");
  if (response.status === 200) return response;
  if (kit) {
    // Do not pass arbitrary server diagnostics into the download UI.
    void response.body?.cancel().catch(() => {});
    if (response.status === 409 || response.status === 412) throw new SaveError("客户端包已变更或不完整，请重新检查清单。");
    if (action === "kit-mods" && [404, 503].includes(response.status)) {
      throw new SaveError("下载工具暂不可用。可以取消勾选「附带模组下载页」后再导出，或更新管理器。");
    }
    if (response.status === 404) throw new SaveError("未找到玩家套件，请刷新实例或更新管理器。");
  }
  if (response.status === 401 || response.status === 403) throw new SaveError("请使用有权操作此实例的账号重新登录。");
  if (kit) throw new SaveError("无法获取玩家套件，请检查清单后重试。");
  throw await apiErrorFromResponse(response);
}

export async function checkClientPack(instance: InstanceDetail, signal: AbortSignal, versions?: readonly string[]): Promise<ClientPlan> {
  const response = await request(instance, "plan", signal, undefined, versions);
  const plan = await response.json();
  if (!plan.ready && plan.code === "SOURCE") throw new MissingModSource(plan.message || "模组缺少可信来源。");
  if (!plan.ready) throw new Error(plan.message || "无法确定客户端版本，请检查实例配置。");
  if (versions && (!Number.isSafeInteger(plan.referenceMatches) || plan.referenceMatches < 0 ||
      plan.referenceMatches > versions.length)) throw new SaveError("未能确认补充来源，请更新管理器并重新核对。");
  if (typeof plan.versionId !== "string" || !digestPattern.test(plan.versionId) ||
      !Array.isArray(plan.mods) || typeof plan.dependencies?.minecraft !== "string") {
    throw new Error("清单无效，请重新检查。");
  }
  return plan;
}

interface SaveBridge {
  postMessage(input: { instanceId: string; versionId?: string; referenceVersions?: string; downloadPage?: "mods" }): Promise<{ state: string; reason?: string }>;
}
type Desktop = Window & { webkit?: { messageHandlers?: {
  saveBackupArchive?: unknown;
  saveClientPack?: SaveBridge;
  saveClientKit?: SaveBridge;
} } };

export type ClientSaveStage = "native" | "receiving" | "verifying";
type StageListener = (stage: ClientSaveStage) => void;
const kitFormat = { label: "玩家套件", bridge: "saveClientKit", prefix: "blockisle-kit-", local: "BlockIsle-kit-", ext: ".zip", max: 8 * 1024 * 1024 } as const;
const formats = {
  pack: { label: "客户端包", bridge: "saveClientPack", prefix: "blockisle-", local: "BlockIsle-client-", ext: ".mrpack", max: 4 * 1024 * 1024 },
  kit: kitFormat,
  "kit-mods": { ...kitFormat, local: "BlockIsle-kit-mods-", downloadPage: "mods" },
} as const;
type Format = typeof formats[keyof typeof formats];
const uncertain = "无法确认保存结果，请先检查所选文件夹，再决定是否重试。";

async function saveNative(bridge: SaveBridge, format: Format, instanceId: string, version?: string, versions?: readonly string[]) {
  // Once the sheet opens, cancellation belongs to macOS, not AbortController.
  let reply;
  try {
    reply = await bridge.postMessage({ instanceId, ...(version ? { versionId: version } : {}),
      ...("downloadPage" in format ? { downloadPage: format.downloadPage } : {}),
      ...(versions ? { referenceVersions: versions.join(",") } : {}) });
  } catch {
    throw new SaveError(uncertain);
  }
  if (reply?.state === "saved") return format.label + "已保存。";
  if (reply?.state === "cancelled") return "已取消保存。";
  if (reply?.state !== "error") throw new SaveError(uncertain);
  const reason = typeof reply.reason === "string" ? reply.reason : "";
  if (reason.endsWith("_CHANGED")) throw new SaveError("客户端包已变更或不完整，请重新检查清单。");
  if (reason.endsWith("DESTINATION_EXISTS")) throw new SaveError("已有同名文件，请换一个文件名。");
  if (reason.endsWith("SAVE_BUSY")) throw new SaveError("请先完成当前的桌面操作。");
  if (reason.endsWith("_SAVE_INSUFFICIENT_SPACE")) throw new SaveError("保存空间不足，请清理磁盘或选择其他位置。");
  if ("downloadPage" in format && reason.endsWith("_UNAVAILABLE") && !reason.endsWith("DESTINATION_UNAVAILABLE")) {
    throw new SaveError("暂时无法导出含下载页的套件。请重新检查清单，或取消勾选「附带模组下载页」后再试。");
  }
  if (reason.endsWith("_TRANSFER_FAILED")) throw new SaveError(format.label + "传输失败，请检查网络后重试。");
  if (reason.endsWith("_EXTENSION")) throw new SaveError("请使用 " + format.ext + " 扩展名保存" + format.label + "。");
  if (reason === "FORBIDDEN") throw new SaveError("请使用有权操作此实例的账号重新登录。");
  throw new SaveError("保存失败。请检查清单并确认保存位置可写，再重试。");
}

// Content-Length alone is not a bound on the data delivered by a stream.
async function readArchive(body: ReadableStream<Uint8Array>, size: number, signal: AbortSignal) {
  const data = new Uint8Array(size);
  const reader = body.getReader();
  const stop = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", stop, { once: true });
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      if (value.byteLength > size - offset) {
        stop();
        throw new SaveError("下载不完整，请重试。");
      }
      data.set(value, offset);
      offset += value.byteLength;
    }
  } finally {
    signal.removeEventListener("abort", stop);
    reader.releaseLock();
  }
  if (offset !== size || data[0] !== 80 || data[1] !== 75 || data[2] !== 3 || data[3] !== 4) {
    throw new SaveError("下载不完整，请重试。");
  }
  return data;
}

async function saveArchive(kind: keyof typeof formats, instance: InstanceDetail, signal: AbortSignal, version?: string,
  onStage?: StageListener, versions?: readonly string[]) {
  signal.throwIfAborted();
  if (version !== undefined && (typeof version !== "string" || !digestPattern.test(version))) {
    throw new SaveError("清单版本无效，请重新检查。");
  }
  if (versions !== undefined) {
    if (!version) throw new SaveError("请先核对补充来源。");
    checkedVersions(versions);
  }
  if (kind === "kit-mods" && !version) throw new SaveError("请先核对客户端清单。");
  const format = formats[kind];
  const handlers = (window as Desktop).webkit?.messageHandlers;
  const bridge = handlers?.[format.bridge];
  if (typeof bridge?.postMessage === "function") {
    onStage?.("native");
    signal.throwIfAborted();
    return saveNative(bridge, format, instance.id, version, versions);
  }
  if (handlers && (kind !== "pack" || handlers.saveBackupArchive || bridge)) {
    throw new SaveError("请更新桌面应用或在浏览器中下载。");
  }

  if (!globalThis.crypto?.subtle?.digest) throw new SaveError("浏览器无法校验文件，请通过本机、HTTPS 或桌面应用下载。");
  onStage?.("receiving");
  signal.throwIfAborted();
  const response = await request(instance, kind, signal, version, versions);
  if (signal.aborted) {
    void response.body?.cancel().catch(() => {});
    signal.throwIfAborted();
  }
  const etag = response.headers.get("etag") ?? "";
  const expected = response.headers.get("x-blockisle-sha256") ?? "";
  if (!/^"[0-9a-f]{64}"$/.test(etag) || (version && etag !== '"' + version + '"') || !digestPattern.test(expected)) {
    void response.body?.cancel().catch(() => {});
    throw new SaveError("客户端包已变更或缺少校验信息，请重新检查清单。");
  }
  const length = response.headers.get("content-length") ?? "";
  const size = Number(length);
  const filename = format.prefix + instance.id + format.ext;
  if (response.redirected || !response.body || response.headers.get("content-type") !== "application/zip" ||
      (response.headers.get("content-encoding") ?? "identity") !== "identity" ||
      response.headers.get("content-disposition") !== 'attachment; filename="' + filename + '"' ||
      !/^[1-9][0-9]{0,6}$/.test(length) || size < 30 || size > format.max) {
    void response.body?.cancel().catch(() => {});
    throw new SaveError(format.label + "响应无效，请重试。");
  }
  const data = await readArchive(response.body, size, signal);
  signal.throwIfAborted();
  onStage?.("verifying");
  signal.throwIfAborted();
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  signal.throwIfAborted();
  const actual = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
  if (actual !== expected) throw new SaveError(format.label + "校验失败，请重新下载。");
  const url = URL.createObjectURL(new Blob([data], { type: "application/zip" }));
  const link = document.createElement("a");
  try {
    link.href = url;
    // Never include an internal instance ID or server name in the shared copy.
    link.download = format.local + etag.slice(1, 13) + format.ext;
    document.body.append(link);
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }
  return "已发起下载，请在浏览器下载记录中查看。";
}

export function saveClientPack(instance: InstanceDetail, signal: AbortSignal, version?: string, onStage?: StageListener, versions?: readonly string[]) {
  return saveArchive("pack", instance, signal, version, onStage, versions);
}

export async function saveClientKit(instance: InstanceDetail, signal: AbortSignal, version?: string, onStage?: StageListener,
  versions?: readonly string[], withMods = false) {
  try {
    return await saveArchive(withMods ? "kit-mods" : "kit", instance, signal, version, onStage, versions);
  } catch (error) {
    if (error instanceof SaveError) throw error;
    if (signal.aborted) throw new DOMException("已取消下载。", "AbortError");
    throw new Error("玩家套件下载失败，请检查网络和浏览器下载记录后再试。");
  }
}
