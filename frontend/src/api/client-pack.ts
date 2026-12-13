import type { InstanceDetail } from "./types";
import { apiErrorFromResponse } from "./errors";

const digestPattern = /^[0-9a-f]{64}$/;

export interface ClientPlan {
  ready: true;
  dependencies: Record<string, string>;
  versionId: string;
  configuredOnly: boolean;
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
// Associate each fetched detail with its originating session, without storing
// tokens on the instance, adding serializable fields or sharing across panels.
const requests = new WeakMap<InstanceDetail, RequestPack>();
export function bindClientPack(instance: InstanceDetail, request: RequestPack) {
  requests.set(instance, request);
}

async function request(instance: InstanceDetail, download: boolean, signal: AbortSignal, version?: string) {
  const send = requests.get(instance);
  if (!send) throw new Error("请刷新实例详情，再检查客户端包。");
  const response = await send(download, signal, version);
  if (response.status === 401 || response.status === 403) throw new Error("请使用有权操作此实例的账号重新登录。");
  if (response.status !== 200) throw await apiErrorFromResponse(response);
  return response;
}

export async function checkClientPack(instance: InstanceDetail, signal: AbortSignal): Promise<ClientPlan> {
  const response = await request(instance, false, signal);
  const plan = await response.json();
  if (!plan.ready) throw new Error(plan.message || "无法确定客户端版本，请检查实例配置。");
  if (typeof plan.versionId !== "string" || !digestPattern.test(plan.versionId) ||
      !Array.isArray(plan.mods) || typeof plan.dependencies?.minecraft !== "string") {
    throw new Error("清单无效，请重新检查。");
  }
  return plan;
}

type Desktop = Window & { webkit?: { messageHandlers?: {
  saveBackupArchive?: unknown;
  saveClientPack?: { postMessage(input: { instanceId: string; versionId?: string }): Promise<{ state: string; reason?: string }> };
} } };

export type ClientSaveStage = "native" | "receiving" | "verifying";

export async function saveClientPack(instance: InstanceDetail, signal: AbortSignal, version?: string,
  onStage?: (stage: ClientSaveStage) => void) {
  signal.throwIfAborted();
  if (version !== undefined && !digestPattern.test(version)) throw new Error("清单版本无效，请重新检查。");
  const handlers = (window as Desktop).webkit?.messageHandlers;
  if (handlers?.saveClientPack) {
    // Once the sheet opens, cancellation belongs to macOS, not AbortController.
    onStage?.("native");
    let reply;
    try {
      reply = await handlers.saveClientPack.postMessage({ instanceId: instance.id, ...(version ? { versionId: version } : {}) });
    } catch {
      throw new Error("无法确认保存结果，请先检查所选文件夹，再决定是否重试。");
    }
    if (reply?.state === "saved") return "客户端包已保存。";
    if (reply?.state === "cancelled") return "已取消保存。";
    if (reply?.reason === "CLIENT_PACK_CHANGED") throw new Error("客户端包已变更或不完整，请重新检查清单。");
    if (reply?.reason?.endsWith("DESTINATION_EXISTS")) throw new Error("已有同名文件，请换一个文件名。");
    if (reply?.reason?.endsWith("SAVE_BUSY")) throw new Error("请先完成当前的桌面操作。");
    if (reply?.reason === "CLIENT_PACK_SAVE_INSUFFICIENT_SPACE") throw new Error("保存空间不足，请清理磁盘或选择其他位置。");
    if (reply?.reason === "CLIENT_PACK_TRANSFER_FAILED") throw new Error("客户端包传输失败，请检查网络后重试。");
    if (reply?.reason === "CLIENT_PACK_EXTENSION") throw new Error("请使用 .mrpack 扩展名保存客户端包。");
    if (reply?.reason === "FORBIDDEN") throw new Error("请使用有权操作此实例的账号重新登录。");
    throw new Error("保存失败。请检查清单并确认保存位置可写，再重试。");
  }
  if (handlers?.saveBackupArchive) throw new Error("请更新桌面应用或在浏览器中下载。");

  if (!globalThis.crypto?.subtle) throw new Error("浏览器无法校验文件，请通过本机、HTTPS 或桌面应用下载。");
  onStage?.("receiving");
  const response = await request(instance, true, signal, version);
  signal.throwIfAborted();
  const etag = response.headers.get("etag") ?? "";
  const expected = response.headers.get("x-blockisle-sha256") ?? "";
  if (!/^"[0-9a-f]{64}"$/.test(etag) || (version && etag !== '"' + version + '"') || !digestPattern.test(expected)) {
    throw new Error("客户端包已变更或缺少校验信息，请重新检查清单。");
  }
  const size = Number(response.headers.get("content-length"));
  const filename = "blockisle-" + instance.id + ".mrpack";
  if (response.headers.get("content-type") !== "application/zip" ||
      response.headers.get("content-disposition") !== 'attachment; filename="' + filename + '"' ||
      !Number.isSafeInteger(size) || size < 30 || size > 4 * 1024 * 1024) throw new Error("客户端包响应无效，请重试。");
  const data = new Uint8Array(await response.arrayBuffer());
  signal.throwIfAborted();
  if (data.length !== size || data[0] !== 80 || data[1] !== 75 || data[2] !== 3 || data[3] !== 4) {
    throw new Error("下载不完整，请重试。");
  }
  onStage?.("verifying");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  signal.throwIfAborted();
  const actual = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
  if (actual !== expected) throw new Error("客户端包校验失败，请重新下载。");
  const url = URL.createObjectURL(new Blob([data], { type: "application/zip" }));
  const link = document.createElement("a");
  try {
    link.href = url;
    // Never include an internal instance ID or server name in the shared copy.
    link.download = "BlockIsle-client-" + etag.slice(1, 13) + ".mrpack";
    document.body.append(link);
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }
  return "已发起下载，请在浏览器下载记录中查看。";
}
