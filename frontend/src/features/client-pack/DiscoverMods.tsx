import { useId, useLayoutEffect, useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import { checkedVersions } from "../../api/client-pack";
import { ApiError } from "../../api/errors";
import { IconSearch, IconShield } from "../../components/icons";
import { MAX_MODS } from "./compare";

interface Props {
  api: ApiClient;
  instanceId: string;
  disabled: boolean;
  /** Return false if the editor already reached its limit. */
  onApply: (ids: readonly string[], unmatched: number) => boolean;
  onPending: (pending: boolean) => void;
}

type Scan = { kind: "scanned"; count: number; snapshot: string };
type State = Scan | { kind: "idle" | "scanning" | "checking" } |
  { kind: "found"; ids: string[]; unmatched: number } | { kind: "error"; message: string };

function parse(value: unknown, scan?: Scan): State {
  const raw = (value as { discovery?: Record<string, unknown> } | null)?.discovery;
  const count = raw?.count;
  if (!raw || typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || count > MAX_MODS) {
    throw new Error();
  }
  if (!scan) {
    if (typeof raw.snapshot !== "string" || !/^[a-f0-9]{64}$/.test(raw.snapshot)) throw new Error();
    return { kind: "scanned", count, snapshot: raw.snapshot };
  }
  if (!Array.isArray(raw.versions) || scan.count !== count || count < 1 ||
    raw.versions.length > count || raw.unmatched !== count - raw.versions.length) throw new Error();
  return { kind: "found", ids: raw.versions.length ? checkedVersions(raw.versions) : [], unmatched: raw.unmatched };
}

function feedback(err: unknown, online: boolean) {
  if (err instanceof ApiError) {
    if (err.status === 401 || err.status === 403) return "仅限本机管理员。请重新登录后扫描。";
    if (err.status === 429) return "请求过于频繁，请稍后重新扫描。";
    if (err.status === 409 || err.status === 412) {
      switch (err.details?.code) {
        case "BUSY": return "后台正在核对其他清单，请稍后重新扫描。";
        case "DUPLICATE": return "发现重复的模组文件，请在组件页核对后重新扫描。";
        case "VERSION":
        case "LOADER":
        case "CORE": return "请先在实例中核对游戏版本和加载器的安装记录。";
        case "ORIGINAL": return "需要原始整合包。请先恢复原包缓存或在导入收件箱放回原包。";
        case "LIMIT": return "文件大小或数量超出范围，请检查是否有空文件或重复模组。";
        case "UNSAFE": return "请检查 mods 中的链接、嵌套目录和无法读取的文件。";
        case "UNVERIFIED":
        case "SIDE": return "无法核对模组文件。请检查 JAR 是否完整、适配该加载器并可在服务器上使用。";
        case "SOURCE": return "已登记模组的来源无法核对，请先检查组件记录。";
        default: return "清单已变化或预览已失效，请检查模组后重新扫描。";
      }
    }
  }
  return online ? "没有收到可核对的结果。请检查网络后重新扫描，也可使用旧包或版本编号。" :
    "未能读取模组清单。请检查实例的核心、模组文件和来源记录。";
}

export function DiscoverMods({ api, instanceId, disabled, onApply, onPending }: Props) {
  const [state, setState] = useState<State>({ kind: "idle" });
  const active = useRef<AbortController | null>(null);
  const hint = useId();
  const online = state.kind === "checking";
  const pending = state.kind === "scanning" || online;
  // Never share a previous preview between sessions or instance selections.
  useLayoutEffect(() => {
    setState({ kind: "idle" });
    return () => {
      active.current?.abort();
      active.current = null;
      onPending(false);
    };
  }, [api, instanceId, onPending]);

  function reset() {
    active.current?.abort();
    active.current = null;
    onPending(false);
    setState({ kind: "idle" });
  }
  async function run(scan?: Scan) {
    if (active.current || disabled || (scan && (scan !== state || !scan.count))) return;
    const task = active.current = new AbortController();
    onPending(true);
    setState({ kind: scan ? "checking" : "scanning" });
    try {
      const result = await api.discoverClientMods(instanceId, task.signal, scan
        ? { action: "lookup", snapshot: scan.snapshot, consent: true } : { action: "preview" });
      if (!task.signal.aborted) setState(parse(result, scan));
    } catch (err) {
      if (!task.signal.aborted) setState({ kind: "error", message: feedback(err, !!scan) });
    } finally {
      if (active.current === task) {
        active.current = null;
        onPending(false);
      }
    }
  }

  const confirm = state.kind === "scanned" && state.count > 0;
  return <section className="pack-discovery" aria-label="识别模组来源">
    <div className="pack-discovery__body">
      {confirm || online ? <IconShield /> : <IconSearch />}
      <div aria-live="polite">
        {state.kind === "idle" && <>
          <strong>没有旧包？从本机识别</strong>
          <p id={hint}>先在本机统计缺少来源的模组。由你决定是否联网查询。</p>
        </>}
        {pending && <p role="status">{online ? "正在向 Modrinth 查询。中止无法撤回已发送的摘要。" : "正在本机扫描，尚未联网查询…"}</p>}
        {state.kind === "scanned" && (state.count ? <>
          <strong>发现 {state.count} 个待识别的模组</strong>
          <p id={hint}>确认后只向 Modrinth 发送这些文件的 SHA-512 摘要，用来查找公开版本。对方可能据此识别你安装的模组。不上传文件、文件名、路径或账号信息。本次确认 5 分钟内有效，只能使用一次。</p>
        </> : <p>没有需要补充来源的模组。可清除补充来源，直接核对客户端清单。</p>)}
        {state.kind === "found" && <>
          <strong>找到 {state.ids.length} 个公开版本{state.unmatched ? `，另有 ${state.unmatched} 个未识别` : ""}</strong>
          <p>{state.unmatched ? "未识别的文件仍需用旧包或版本编号补齐。" : "填入后再核对游戏版本、依赖和分享条件。"}</p>
          {!!state.ids.length && <details><summary>查看识别结果</summary><code>{state.ids.join("  ")}</code></details>}
        </>}
        {state.kind === "error" && <p role="alert">{state.message}</p>}
      </div>
    </div>
    <div className="client-pack__buttons">
      {pending ? <button type="button" onClick={reset}>{online ? "中止查询" : "中止扫描"}</button> :
        confirm ? <>
          <button type="button" disabled={disabled} onClick={reset}>暂不发送</button>
          <button type="button" disabled={disabled} className="client-pack__download" aria-describedby={hint}
            onClick={() => void run(state)}>发送 {state.count} 个摘要并查询</button>
        </> : <>
          <button type="button" disabled={disabled} aria-describedby={state.kind === "idle" ? hint : undefined}
            onClick={() => void run()}>{state.kind === "idle" ? "在本机扫描" : "重新扫描"}</button>
          {state.kind === "found" && !!state.ids.length && <button type="button" className="client-pack__download"
            disabled={disabled} onClick={() => { if (onApply(state.ids, state.unmatched)) reset(); }}>填入识别到的编号</button>}
        </>}
    </div>
  </section>;
}
