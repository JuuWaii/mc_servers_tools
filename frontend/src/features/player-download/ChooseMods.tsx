import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { IconArchive, IconCheck, IconDownload, IconSearch } from "../../components/icons";
import { CheckError, checkPlayerMods, type ExpectedMod, type PlayerManifest } from "../client-pack/verify";
import { useFileDrop } from "../client-pack/fileDrop";
import { droppedMods, pickedFolder } from "../player-check/folder";
import { NetworkOptions, type NetworkControl } from "./NetworkOptions";
import { VersionLink } from "./VersionLink";
import { canPickMerge } from "./mergeSave";
import { LocalJars } from "./LocalJars";
import { MAX_BATCH_BYTES, MAX_JOINED_BYTES, MAX_LOCAL_ARCHIVES, MIN_DUAL_BYTES } from "./engine";
import { matchArchives } from "./matchArchives";
import { BATCH_TARGETS, type BatchTarget, choose, FILES_PER_PAGE as PAGE, planBatches, size } from "./selection";

interface Props {
  manifest: PlayerManifest;
  network?: NetworkControl;
  busy: boolean;
  select?: () => void;
  restoring: boolean;
  restore: (file: File) => void;
  cancelRead: () => void;
  merge: (selection: ExpectedMod[]) => void;
  continuous: (groups: ExpectedMod[][], output: "file" | "browser", copies?: ReadonlyMap<string, File>) => void;
  start: (groups: ExpectedMod[][], jars?: File[], assembly?: ReadonlyMap<string, File>) => void;
}

export function ChooseMods({ manifest, network, busy, select, restoring, restore, cancelRead, merge, continuous, start }: Props) {
  const progress = useRef<HTMLInputElement>(null);
  const { mods } = manifest;
  const [copies, setCopies] = useState<ReadonlyMap<string, File>>(new Map());
  const [assemble, setAssemble] = useState(false);
  const matched = useMemo(() => new Set(copies.keys()), [copies]);
  const excluded = assemble ? new Set<string>() : matched;
  const [selected, setSelected] = useState(() => choose(mods, matched, false));
  const [showMatched, setShowMatched] = useState(true);
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const [checked, setChecked] = useState(false);
  const [checking, setChecking] = useState("");
  const [problem, setProblem] = useState("");
  const active = useRef<AbortController | null>(null);
  const folder = useRef<HTMLInputElement>(null);
  const files = useRef<HTMLInputElement>(null);
  const archives = useRef<HTMLInputElement>(null);
  const [archiveMatch, setArchiveMatch] = useState<{ count: number; bytes: number }>();
  const supportsFolder = "webkitdirectory" in document.createElement("input");
  const disabled = busy || !!checking;
  const [target, setTarget] = useState<BatchTarget>(128);
  const plan = useMemo(() => planBatches(mods, selected, target), [mods, selected, target]);
  const [format, setFormat] = useState<{ plan: typeof plan; output: "file" | "browser" }>();
  const direct = canPickMerge();
  const portable = plan.total <= MAX_BATCH_BYTES;
  const multi = plan.groups.length > 1 && plan.total <= MAX_JOINED_BYTES;
  const output = multi && format?.plan === plan && (format.output === "file" ? direct : portable)
    ? format.output : undefined;
  const showTarget = plan.total > 8 * 1024 ** 2 && selected.size > 1;
  const singles = target === 128 ? 0 : plan.groups.filter(group => group[0]!.size > target * 1024 ** 2).length;
  const required = mods.filter(m => m.client === "required").length;
  const oversized = mods.filter(m => m.size > MAX_BATCH_BYTES && !matched.has(m.project)).length;
  const key = search.trim().toLowerCase();
  const showing = mods.filter(m => showMatched || !matched.has(m.project));
  const view = showing.filter(m => !key || [m.title, m.project, m.version].some(v => v.toLowerCase().includes(key)));
  const hiddenSelections = mods.filter(m => !showMatched && matched.has(m.project) && selected.has(m.project)).length;
  const reused = mods.filter(m => matched.has(m.project) && selected.has(m.project));
  const remaining = plan.total - reused.reduce((n, m) => n + m.size, 0);
  const offline = assemble && remaining === 0;
  const candidates = output && assemble ? plan.groups.map(group => group.filter(mod => !matched.has(mod.project))) : plan.groups;
  const visible = view.slice(page * PAGE, (page + 1) * PAGE);

  useLayoutEffect(() => () => active.current?.abort(), []);

  function toggle(project: string) {
    const next = new Set(selected);
    if (next.has(project)) next.delete(project);
    else next.add(project);
    setSelected(next);
  }

  function changeMode(include: boolean) {
    if (include === assemble || disabled) return;
    const next = new Set(selected);
    for (const mod of mods) {
      if (!matched.has(mod.project)) continue;
      if (!include) next.delete(mod.project);
      else if (mod.client === "required") next.add(mod.project);
    }
    setAssemble(include);
    setSelected(next);
    setShowMatched(include);
    setSearch("");
    setPage(0);
  }

  function forget() {
    setCopies(new Map());
    setArchiveMatch(undefined);
    setChecked(false);
    setAssemble(false);
    setShowMatched(true);
    setSelected(choose(mods, new Set(), false));
    setSearch("");
    setPage(0);
    setProblem("");
  }

  async function inspect(get: (signal: AbortSignal) => File[] | Promise<File[]>, archive = false) {
    if (active.current || disabled) return;
    const current = new AbortController();
    active.current = current;
    const { signal } = current;
    setChecking("读取本机文件…");
    setProblem("");
    try {
      const local = await get(signal);
      let candidates: Map<string, File>;
      let summary: { count: number; bytes: number } | undefined;
      if (archive) {
        const result = await matchArchives(mods, local, signal, (step, i, n) => {
          setChecking((step === "directory" ? "读取 ZIP 目录 " : "核对包内模组 ") + i + " / " + n);
        });
        candidates = result.copies;
        summary = { count: result.archives, bytes: result.bytes };
      } else {
        const matches = new Map<string, File>();
        const result = await checkPlayerMods(manifest, local, signal, (i, n) => {
          if (!signal.aborted) setChecking("正在核对 " + i + " / " + n);
        }, undefined, (project, file) => matches.set(project, file));
        if (result.unreadable.length) throw new CheckError("部分文件无法读取，暂未更改选择。请检查读取权限后重新核对。");
        candidates = matches;
      }
      if (signal.aborted) return;
      setArchiveMatch(summary);
      const found = new Set(candidates.keys());
      setCopies(candidates);
      setAssemble(false);
      setShowMatched(!found.size);
      setSelected(choose(mods, found, false));
      setChecked(true);
      setPage(0);
      setSearch("");
    } catch (e) {
      if (!signal.aborted) setProblem(e instanceof CheckError ? e.message : "核对失败。请重新选择文件。");
    } finally {
      if (current === active.current) { setChecking(""); active.current = null; }
    }
  }
  function inspectZip(list: FileList, transfer?: DataTransfer) {
    void inspect(() => {
      if (list.length > MAX_LOCAL_ARCHIVES) throw new CheckError("请一次选择 1 至 8 份方屿模组 ZIP。");
      if (transfer?.items?.length) {
        const items = Array.from(transfer.items).filter(item => item.kind === "file");
        if (items.length !== list.length || items.some(item => item.webkitGetAsEntry?.()?.isDirectory)) {
          throw new CheckError("请单独拖入模组 ZIP，不要混选文件夹。");
        }
      }
      return Array.from(list);
    }, true);
  }
  const drop = useFileDrop(!disabled, dt => {
    if (dt.files.length <= 1024 && Array.from(dt.files).some(file => /\.zip$/i.test(file.name))) {
      inspectZip(dt.files, dt);
    } else void inspect(signal => droppedMods(dt, signal));
  });

  return <>
    <div className="pd-resume">
      <input type="file" ref={progress} hidden accept=".biresume" aria-label="选择下载进度文件" disabled={disabled}
        onChange={event => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file && !disabled) restore(file);
        }} />
      {restoring ? <>
        <small role="status">正在本机校验进度文件…</small>
        <button type="button" onClick={cancelRead}>取消读取</button>
      </> : <>
        <small>上次已保存 .biresume 文件？可以从这里继续。</small>
        <button type="button" className="pd-quiet" disabled={disabled} onClick={() => progress.current?.click()}>打开下载进度</button>
      </>}
    </div>
    <section className="pd-existing" {...drop}>
      <div>
        <h2>{checked ? "已匹配 " + matched.size + " / " + mods.length + " 个模组" : "已有模组？可以先排除相同的文件"}</h2>
        <p>{checked ? <>
          {archiveMatch && <>{archiveMatch.count} 份模组 ZIP · 可复用 {size(archiveMatch.bytes)}。</>}
          重新核对会重置选择。文件只在本页使用。
        </> : <>拖入 <code>mods</code> 文件夹、JAR，或方屿保存的模组 ZIP（最多 8 份）。默认只勾选缺少的必需项。</>}</p>
      </div>
      <div className="pd-actions pd-source-pickers">
        {supportsFolder && <>
          <input ref={folder} aria-label="核对 mods 文件夹" type="file" multiple {...{ webkitdirectory: "" }} hidden
            onChange={e => {
              const entries = e.currentTarget.files;
              if (entries?.length) void inspect(() => pickedFolder(entries));
              e.currentTarget.value = "";
            }} />
          <button type="button" disabled={disabled} onClick={() => folder.current?.click()}>选择文件夹</button>
        </>}
        <input ref={files} aria-label="核对已有的 JAR" type="file" multiple accept=".jar" hidden
          onChange={e => {
            const list = e.currentTarget.files;
            if (list?.length) void inspect(() => Array.from(list));
            e.currentTarget.value = "";
          }} />
        <button type="button" disabled={disabled} onClick={() => files.current?.click()}>选择 JAR</button>
        <input ref={archives} aria-label="核对已有的模组 ZIP" type="file" multiple accept=".zip" hidden
          onChange={e => {
            const list = e.currentTarget.files;
            if (list?.length) inspectZip(list);
            e.currentTarget.value = "";
          }} />
        <button type="button" disabled={disabled} onClick={() => archives.current?.click()}>选择 ZIP</button>
      </div>
      {checking && <div className="pd-actions"><span role="status">{checking}</span>
        <button type="button" onClick={() => active.current?.abort()}>取消核对</button></div>}
      {problem && <p role="alert">{problem}</p>}
      {checked && <div className="pd-split">
        {matched.size > 0 ? <div role="group" aria-label="使用已匹配的模组" className="pd-purpose">
          <button type="button" disabled={disabled} aria-pressed={!assemble} onClick={() => changeMode(false)}>只补缺</button>
          <button type="button" disabled={disabled} aria-pressed={assemble} onClick={() => changeMode(true)}>为新实例组包</button>
        </div> : <span role="status">{archiveMatch ? "没找到相同版本的模组，请核对清单和 ZIP。" : "漏选本机文件也会显示为缺少。"}</span>}
        <div className="pd-actions">
          {!!matched.size && <button type="button" disabled={disabled} onClick={() => {
            setShowMatched(!showMatched);
            setPage(0);
          }}>{showMatched ? "隐藏已匹配项" : "查看已匹配项"}</button>}
          <button type="button" className="pd-quiet" disabled={disabled} onClick={forget}>清除核对</button>
        </div>
      </div>}
      {checked && !!matched.size && <p role="status">{assemble
        ? "把勾选的模组另存到 ZIP，不改动原文件。请为新实例单独安装游戏和加载器。"
        : archiveMatch ? "只下载缺少的模组。想要完整的 ZIP，请选「为新实例组包」。"
        : "默认跳过匹配项。漏选的文件也会显示为缺少。"}</p>}
    </section>
    <section className="pd-choose" aria-labelledby="pd-choose">
      <div className="pd-split">
        <h2 id="pd-choose">选择模组 <small>必需 {required} · 可选 {mods.length - required}</small></h2>
        {select && <button type="button" className="pd-quiet" disabled={disabled} onClick={select}>换一个包</button>}
      </div>
      {oversized > 0 && <p className="pd-warning">{oversized} 个文件超过 128 MiB，请从对应版本页手动下载。</p>}
      <div className="pd-split">
        <div className="pd-actions">
          <button type="button" disabled={disabled} onClick={() => setSelected(choose(mods, excluded, false))}>{excluded.size ? "只选缺少的必需项" : "只选必需"}</button>
          {required < mods.length && <button type="button" disabled={disabled} onClick={() => setSelected(choose(mods, excluded, true))}>包含可选</button>}
          <button type="button" className="pd-quiet" disabled={disabled} onClick={() => setSelected(new Set())}>取消全选</button>
        </div>
        <label className="pd-search"><IconSearch size={16} />
          <input type="search" value={search} aria-label="搜索模组" placeholder="名称或项目编号" maxLength={200}
            onChange={e => { setSearch(e.currentTarget.value); setPage(0); }} />
        </label>
      </div>
      {key && <small>找到 {view.length} 项。搜索只影响显示，批量选择和下载包含其他页的模组。</small>}
      {!view.length && <p role="status">{!showing.length ? "清单中的模组在本机都有相同文件，无需下载。" : "没有匹配的模组。请更改或清空搜索词。"}</p>}
      <ul className="pd-list" aria-label="可选文件" hidden={!view.length}>
        {visible.map(mod => <li key={mod.project}>
          <label>
            <input type="checkbox" checked={selected.has(mod.project)} disabled={disabled || mod.size > MAX_BATCH_BYTES}
              onChange={() => toggle(mod.project)} aria-label={mod.title} />
            <span><b>{mod.title}</b><small>{mod.client === "required" ? "必需" : "可选"} · {size(mod.size)}
              {matched.has(mod.project) && <span className="pd-match"><IconCheck size={13} /> 已匹配</span>}
              {mod.size > MAX_BATCH_BYTES && " · 需手动下载"}</small></span>
          </label>
          <VersionLink mod={mod} />
        </li>)}
      </ul>
      {view.length > PAGE && <div className="pd-actions">
        <button disabled={!page} onClick={() => setPage(page - 1)}>上一页</button>
        <span>{page + 1} / {Math.ceil(view.length / PAGE)}</span>
        <button disabled={(page + 1) * PAGE >= view.length} onClick={() => setPage(page + 1)}>下一页</button>
      </div>}
    </section>
    {network && !(offline && output) && <NetworkOptions {...network} disabled={disabled} continuous={!!output}
      dualEligible={candidates.some(group => group.some(mod => mod.size >= MIN_DUAL_BYTES))}
      batchSize={candidates.reduce((max, group) => Math.max(max, group.length), 0)} />}
    <section className="pd-order">
      <div>
        <h2 aria-live="polite">已选 {selected.size} 个 · {size(plan.total)}</h2>
        {assemble && !!selected.size && <p className="pd-reuse-count">{remaining
          ? <>可复用 {reused.length} 个 · 待补齐 {selected.size - reused.length} 个（{size(remaining)}）</>
          : <>所选 {reused.length} 个都已匹配，可离线组包。</>}</p>}
        {hiddenSelections > 0 && <p>含 {hiddenSelections} 个已隐藏的匹配项。</p>}
        {showTarget && <label className="pd-batch-target">
          每批目标
          <select value={target} disabled={disabled} aria-describedby="pd-size-plan"
            onChange={event => {
              const value = Number(event.currentTarget.value);
              const choice = BATCH_TARGETS.find(item => item === value);
              if (choice) setTarget(choice);
            }}>
            {BATCH_TARGETS.map(item => <option key={item} value={item}>{item} MiB{item === 128 ? "（默认）" : ""}</option>)}
          </select>
        </label>}
        {multi && (direct || portable) && <label className="pd-batch-target">
          保存方式
          <select value={output ?? "separate"} disabled={disabled} aria-describedby="pd-size-plan"
            onChange={event => {
              const option = event.currentTarget.value;
              setFormat(option === "file" || option === "browser" ? { plan, output: option } : undefined);
            }}>
            <option value="separate">每批单独保存</option>
            {direct && <option value="file">{assemble ? "连续组包" : "连续下载"}到一个 ZIP · 选择位置</option>}
            {portable && <option value="browser">{assemble ? "连续组包" : "连续下载"}到一个 ZIP · 浏览器保存</option>}
          </select>
        </label>}
        {showTarget && <p id="pd-size-plan" aria-live="polite">
          {output ? <>按顺序{assemble ? "处理" : "下载"} {plan.groups.length} 批，逐批核对，合成一个 ZIP。</>
            : plan.groups.length > 1 ? <>分 {plan.groups.length} 批，每批单独保存。</> : "保存为一份 ZIP。"}
          {!output && (singles ? <>{singles} 个文件超过目标，将各自单独打包。</> : target > 8 ? "内存紧张时可选更小的批次。" : "")}
        </p>}
        {output && <p id="pd-continuous">
          {output === "file" ? "先选一个新文件名，写入失败或取消时可能只留下空文件。" : "请在全部完成后点保存。"}
          {assemble && (offline ? "全程离线，不改动原文件。" : "每批先核对已有文件，再下载缺少的模组。核对失败时会暂停。")}
          {!offline && "暂停后可以先保存已校验的模组。"}关闭页面会丢失未保存的进度。
        </p>}
        {multi && !direct && !portable && <p>想连续保存为一份 ZIP？请把 BlockIsle-Mods.html 保存到本机，用支持选择保存位置的浏览器打开。</p>}
        {plan.groups.length > 1 && <details className="pd-plan">
          <summary>查看每批大小</summary>
          <ol aria-label="分批预览">
            {plan.groups.map((group, i) => {
              const bytes = group.reduce((total, file) => total + file.size, 0);
              return <li key={group[0]!.project}>
                <span>第 {i + 1} 批 · {group.length} 个</span>
                <b>{size(bytes)}</b>
                {bytes > target * 1024 ** 2 && <small>{output ? "独立一批" : "单独打包"}</small>}
              </li>;
            })}
          </ol>
        </details>}
        {(!assemble || (!!output && !offline)) && network?.cooldown.waiting && <p className="pd-wait">下载源繁忙。请等待 {network.cooldown.time} 后手动开始。</p>}
        {(!assemble || remaining > 0) && <p id="pd-privacy">确认下载后，浏览器会从 <b>cdn.modrinth.com</b> 获取文件。不上传本机文件、核对结果或登录信息。</p>}
        {!output && <p id="pd-offline">{!assemble
          ? "先用本地 JAR 或方屿保存的模组 ZIP 补齐。一次最多选 8 份 ZIP，也能复用合并包。模组合计最多 1 GiB，重复的只留一份。"
          : remaining ? "每批先在本机重新校验。缺少的文件可另选本地 JAR 或模组 ZIP，也可以确认后下载。"
          : "先在本机重新校验每个文件，再按清单里的名称保存。"}</p>}
      </div>
      <div className="pd-actions pd-order-buttons">
        {assemble && !output ? <button type="button" className="pd-primary" aria-describedby="pd-offline"
          disabled={disabled || !plan.groups.length} onClick={() => start(plan.groups, undefined, copies)}>
          <IconArchive size={18} />{plan.groups.length > 1 ? "准备第 1 批" : "准备模组包"}
        </button> : output ? <button type="button" className="pd-primary" aria-describedby={offline ? "pd-continuous" : "pd-continuous pd-privacy"}
          disabled={disabled || (!offline && network?.cooldown.waiting)} onClick={() => continuous(plan.groups, output, assemble ? copies : undefined)}>
          {offline ? <IconArchive size={18} /> : <IconDownload size={18} />}
          {offline ? (output === "file" ? "选择位置并离线组包" : "离线组包")
            : assemble ? (output === "file" ? "选择位置并补齐" : "下载缺少项并组包")
            : output === "file" ? "选择位置并下载" : "连续下载"} {plan.groups.length} 批
        </button> : <>
          <LocalJars label="先用本地 JAR" offerArchive disabled={disabled || !plan.groups.length} description="pd-offline"
            onChoose={files => start(plan.groups, files)} />
          <button type="button" className="pd-primary" aria-describedby="pd-privacy" disabled={disabled || !plan.groups.length || network?.cooldown.waiting}
            onClick={() => start(plan.groups)}><IconDownload size={18} />{plan.groups.length > 1 ? "下载第 1 批" : "下载并校验"}</button>
        </>}
      </div>
    </section>
    {mods.length > 1 && <div className="pd-merge-link">
      <p>已经分批下载好了？{selected.size < 2 ? "请勾选至少 2 个模组。" : plan.total > MAX_JOINED_BYTES
        ? "合并上限为 1 GiB，请减少勾选。" : "可以把勾选的模组合成一份 ZIP。"}</p>
      <button type="button" disabled={disabled || selected.size < 2 || plan.total > MAX_JOINED_BYTES}
        onClick={() => merge(plan.groups.flat())}><IconArchive size={17} />合并各批 ZIP</button>
    </div>}
  </>;
}
