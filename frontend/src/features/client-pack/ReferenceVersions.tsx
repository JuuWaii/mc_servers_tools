import { useId, useLayoutEffect, useRef, useState } from "react";
import { droppedPack, useFileDrop } from "./fileDrop";
import { readPlayerManifest } from "./verify";
import { MAX_MODS } from "./compare";
import type { ApiClient } from "../../api/client";
import { DiscoverMods } from "./DiscoverMods";

interface Props {
  instanceId: string;
  discoveryApi?: ApiClient;
  busy: boolean;
  onReview: (versions: readonly string[]) => void;
}

const publicID = /^[A-Za-z0-9]{8}$/;
const versionPage = /^https:\/\/modrinth\.com\/mod\/[A-Za-z0-9_-]+\/version\/([A-Za-z0-9]{8})\/?$/;
const cdnPage = /^https:\/\/cdn\.modrinth\.com\/data\/[A-Za-z0-9]{8}\/versions\/([A-Za-z0-9]{8})\/[^\\/?#\s]+\.jar$/i;

// Accept only whole entries. Never try to find a possible ID in a private
// path, query string or arbitrary clipboard text. No given URL is opened.
export function parseVersionText(value: string) {
  const entries = new Set<string>();
  if (value.length > 65_536) return null;
  for (const part of value.trim().split(/[\s,，]+/u)) {
    if (!part) continue;
    const id = publicID.test(part) ? part : versionPage.exec(part)?.[1] ?? cdnPage.exec(part)?.[1];
    if (!id) return null;
    entries.add(id);
    if (entries.size > MAX_MODS) return null;
  }
  return [...entries];
}

export function ReferenceVersions({ busy, onReview, instanceId, discoveryApi }: Props) {
  const [fileIDs, setFileIDs] = useState<readonly string[]>([]);
  const [manual, setManual] = useState("");
  const [discovering, setDiscovering] = useState(false);
  const [recognized, setRecognized] = useState<{ ids: readonly string[]; unmatched: number }>();
  const [issue, setIssue] = useState("");
  const [reading, setReading] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const active = useRef<AbortController | null>(null);
  const id = useId();
  const extra = parseVersionText(manual);
  const versions = Array.from(new Set([...fileIDs, ...(recognized?.ids ?? []), ...(extra ?? [])]));
  const disabled = reading || busy || discovering;
  const invalid = !extra ? "请使用 8 位版本编号，或含该编号的 Modrinth 模组版本链接。请移除查询参数。"
    : versions.length > MAX_MODS ? "合并后超过 512 个版本，请减少编号。" : "";
  const drop = useFileDrop(!disabled, dt => { void inspect(droppedPack(dt)); });
  useLayoutEffect(() => () => {
    active.current?.abort();
    active.current = null;
  }, []);

  async function inspect(file: File | null) {
    if (disabled || active.current) return;
    setIssue("");
    setFileIDs([]);
    if (!file) { setIssue("请一次只选一个旧客户端包或玩家套件。"); return; }
    const task = active.current = new AbortController();
    setReading(true);
    try {
      const manifest = await readPlayerManifest(file, task.signal);
      if (task.signal.aborted) return;
      if (!manifest.mods.length) {
        setIssue("旧包里没有模组。可以粘贴公开版本编号。");
        return;
      }
      setFileIDs(manifest.mods.map(mod => mod.version));
    } catch {
      if (!task.signal.aborted) setIssue("旧包无法核对，请选择方屿原样导出的 .mrpack 或玩家套件 ZIP。");
    } finally {
      if (active.current === task) {
        active.current = null;
        setReading(false);
      }
    }
  }

  return <div className="pack-reference" {...drop}>
    <div>
      <strong>为手动放入的模组补充来源</strong>
      <p>{discoveryApi ? "可在本机扫描、使用旧包或粘贴公开版本编号。" : "选择旧包或粘贴公开版本编号。"}方屿会逐个核对服务器上的 JAR，忽略旧包里多余的模组。不会改写实例文件。</p>
    </div>
    {discoveryApi && <>
      {!recognized ? <DiscoverMods api={discoveryApi} instanceId={instanceId} disabled={busy || reading}
        onPending={setDiscovering} onApply={(ids, unmatched) => {
          if (new Set([...fileIDs, ...ids, ...(extra ?? [])]).size > MAX_MODS) {
            setIssue("合并后超过 512 个版本。请先移除旧包或减少手动输入的编号。");
            return false;
          }
          setIssue("");
          setRecognized({ ids, unmatched });
          return true;
        }} /> : <div className="client-pack__buttons">
        <span role="status">已填入 {recognized.ids.length} 个识别到的编号。{recognized.unmatched
          ? `另有 ${recognized.unmatched} 个模组需要用旧包或编号补齐。` : "重复编号会自动合并。"}</span>
        <button type="button" disabled={disabled} onClick={() => setRecognized(undefined)}>移除识别结果</button>
      </div>}
    </>}
    <div className="client-pack__buttons">
      <input ref={picker} type="file" hidden accept=".mrpack,.zip" disabled={disabled} aria-label="选择来源清单"
        onChange={event => {
          const input = event.currentTarget;
          const file = input.files?.[0];
          input.value = "";
          if (file) void inspect(file);
        }} />
      <button type="button" disabled={disabled} onClick={() => picker.current?.click()}>
        {reading ? "正在读取…" : fileIDs.length ? "换一个旧包" : "从旧包读取编号"}
      </button>
      {fileIDs.length ? <>
        <span>已读取 {fileIDs.length} 个版本</span>
        <button type="button" disabled={disabled} onClick={() => setFileIDs([])}>移除旧包</button>
      </> : <span>也可拖入方屿导出的 .mrpack 或玩家套件 ZIP</span>}
    </div>
    {issue && <p role="alert">{issue}</p>}
    <div className="pack-reference__editor">
      <label htmlFor={id + "-versions"}>Modrinth 版本编号或版本链接</label>
      <textarea id={id + "-versions"} className="field__input" rows={2} value={manual} disabled={disabled} spellCheck={false}
        autoComplete="off" autoCapitalize="off" placeholder="每行一个，注意区分版本编号和项目编号"
        aria-describedby={invalid ? id + "-invalid" : undefined}
        aria-invalid={!!invalid} onChange={e => { setManual(e.currentTarget.value); setIssue(""); }} />
    </div>
    {invalid && <p role="alert" id={id + "-invalid"}>{invalid}</p>}
    {!invalid && !!versions.length && <details>
      <summary>查看将用于核对的 {versions.length} 个版本编号</summary>
      <code>{versions.join("  ")}</code>
    </details>}
    <p id={id}>点击「核对补充来源」时，只用列表中的公开版本编号向 Modrinth 查询。不会上传旧包、JAR、文件名或校验值。</p>
    <div className="client-pack__buttons">
      <button type="button" className="client-pack__download" aria-describedby={id}
        disabled={disabled || !!invalid || !versions.length} onClick={() => onReview(Object.freeze(versions))}>
        核对补充来源
      </button>
    </div>
  </div>;
}
