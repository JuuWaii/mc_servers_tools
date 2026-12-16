import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import { checkedVersions } from "../../api/client-pack";
import { retryTime } from "../readWait";
import { discoveryFeedback, discoveryWait } from "./discoveryFeedback";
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

const previewTTL = 5 * 60_000;
type Scan = { kind: "scanned"; count: number; snapshot: string; until: number; deadline: number };
type State = Scan | { kind: "idle" | "scanning" | "checking" } |
  { kind: "found"; ids: string[]; unmatched: number } | { kind: "error"; message: string };

const expired: State = { kind: "error", message: "本次预览已过期，尚未发送摘要。请重新扫描并确认。" };
function remaining(scan: Scan) {
  return Math.min(scan.until - Date.now(), scan.deadline - performance.now());
}

function parse(value: unknown, until: number, deadline: number, scan?: Scan): State {
  const raw = (value as { discovery?: Record<string, unknown> } | null)?.discovery;
  const count = raw?.count;
  if (!raw || typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || count > MAX_MODS) {
    throw new Error();
  }
  if (!scan) {
    if (typeof raw.snapshot !== "string" || !/^[a-f0-9]{64}$/.test(raw.snapshot)) throw new Error();
    const result: Scan = { kind: "scanned", count, snapshot: raw.snapshot, until, deadline };
    return count && remaining(result) <= 0 ? expired : result;
  }
  if (!Array.isArray(raw.versions) || scan.count !== count || count < 1 ||
    raw.versions.length > count || raw.unmatched !== count - raw.versions.length) throw new Error();
  return { kind: "found", ids: raw.versions.length ? checkedVersions(raw.versions) : [], unmatched: raw.unmatched };
}

export function DiscoverMods({ api, instanceId, disabled, onApply, onPending }: Props) {
  const [state, setState] = useState<State>({ kind: "idle" });
  const active = useRef<AbortController | null>(null);
  const hint = useId();
  const pauseHint = useId();
  const scanUntil = discoveryWait.preview.useWait(api);
  const lookupUntil = discoveryWait.lookup.useWait(api);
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

  // Start the five-minute window conservatively, before the local scan.
  // Re-check on click as background tabs and sleeping Macs can delay timers.
  useEffect(() => {
    if (state.kind !== "scanned" || !state.count) return;
    const timer = setTimeout(() => setState(current => current === state ? expired : current),
      Math.max(0, Math.ceil(remaining(state))));
    return () => clearTimeout(timer);
  }, [state]);

  function reset() {
    active.current?.abort();
    active.current = null;
    onPending(false);
    setState({ kind: "idle" });
  }
  async function run(scan?: Scan) {
    if (active.current || disabled || (scan && (scan !== state || !scan.count))) return;
    const action = scan ? "lookup" : "preview";
    if (scan && remaining(scan) <= 0) return setState(expired);
    if (discoveryWait[action].cooldown(api)) return;
    const until = Date.now() + previewTTL;
    const deadline = performance.now() + previewTTL;
    const task = active.current = new AbortController();
    onPending(true);
    setState({ kind: scan ? "checking" : "scanning" });
    try {
      const result = await api.discoverClientMods(instanceId, task.signal, scan
        ? { action: "lookup", snapshot: scan.snapshot, consent: true } : { action: "preview" });
      if (!task.signal.aborted) setState(parse(result, until, deadline, scan));
    } catch (err) {
      if (task.signal.aborted) return;
      const { message, wait } = discoveryFeedback(err, action);
      if (wait) discoveryWait[action].remember(api, wait);
      setState({ kind: "error", message });
    } finally {
      if (active.current === task) {
        active.current = null;
        onPending(false);
      }
    }
  }

  const confirm = state.kind === "scanned" && state.count > 0;
  const showScanWait = !pending && !confirm && scanUntil > 0;
  const showLookupWait = !pending && lookupUntil > 0;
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
          <p id={hint}>确认后只向 Modrinth 发送这些文件的 <span className="pack-discovery__algorithm">SHA-512</span> 摘要，用来查找公开版本。对方可能据此识别你安装的模组。不上传文件、文件名、路径或账号信息。预览自扫描开始 5 分钟内有效，只能使用一次。</p>
        </> : <p>没有需要补充来源的模组。可清除补充来源，直接核对客户端清单。</p>)}
        {state.kind === "found" && <>
          <strong>找到 {state.ids.length} 个公开版本{state.unmatched ? `，另有 ${state.unmatched} 个未识别` : ""}</strong>
          <p>{state.unmatched ? "未识别的文件仍需用旧包或版本编号补齐。" : "填入后再核对游戏版本、依赖和分享条件。"}</p>
          {!!state.ids.length && <details><summary>查看识别结果</summary><code>{state.ids.join("  ")}</code></details>}
        </>}
        {state.kind === "error" && <p role="alert">{state.message}</p>}
        {(showScanWait || showLookupWait) && <div id={pauseHint}>
          {showScanWait && <p>本机扫描暂停。{retryTime(scanUntil)}</p>}
          {showLookupWait && <p>联网识别暂停。{retryTime(lookupUntil)}{confirm && lookupUntil >= state.until ?
            "届时需重新扫描。" : "不会自动发送摘要。"}</p>}
        </div>}
      </div>
    </div>
    <div className="client-pack__buttons">
      {pending ? <button type="button" onClick={reset}>{online ? "中止查询" : "中止扫描"}</button> :
        confirm ? <>
          <button type="button" disabled={disabled} onClick={reset}>暂不发送</button>
          <button type="button" disabled={disabled || showLookupWait} className="client-pack__download"
            aria-describedby={showLookupWait ? hint + " " + pauseHint : hint}
            onClick={() => void run(state)}>发送 {state.count} 个摘要并查询</button>
        </> : <>
          <button type="button" disabled={disabled || showScanWait}
            aria-describedby={showScanWait ? pauseHint : state.kind === "idle" ? hint : undefined}
            onClick={() => void run()}>{state.kind === "idle" ? "在本机扫描" : "重新扫描"}</button>
          {state.kind === "found" && !!state.ids.length && <button type="button" className="client-pack__download"
            disabled={disabled} onClick={() => { if (onApply(state.ids, state.unmatched)) reset(); }}>填入识别到的编号</button>}
        </>}
    </div>
  </section>;
}
