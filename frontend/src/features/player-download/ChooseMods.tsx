import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { IconCheck, IconDownload, IconSearch } from "../../components/icons";
import { CheckError, checkPlayerMods, type ExpectedMod, type PlayerManifest } from "../client-pack/verify";
import { useFileDrop } from "../client-pack/fileDrop";
import { droppedMods, pickedFolder } from "../player-check/folder";
import { NetworkOptions, type NetworkControl } from "./NetworkOptions";
import { VersionLink } from "./VersionLink";
import { LocalJars } from "./LocalJars";
import { MAX_BATCH_BYTES } from "./engine";
import { choose, FILES_PER_PAGE as PAGE, planBatches, size } from "./selection";

interface Props {
  manifest: PlayerManifest;
  network?: NetworkControl;
  busy: boolean;
  select?: () => void;
  restoring: boolean;
  restore: (file: File) => void;
  cancelRead: () => void;
  start: (groups: ExpectedMod[][], jars?: File[]) => void;
}

export function ChooseMods({ manifest, network, busy, select, restoring, restore, cancelRead, start }: Props) {
  const progress = useRef<HTMLInputElement>(null);
  const { mods } = manifest;
  const [matched, setMatched] = useState<Set<string>>(new Set());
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
  const supportsFolder = "webkitdirectory" in document.createElement("input");
  const disabled = busy || !!checking;
  const plan = useMemo(() => planBatches(mods, selected), [mods, selected]);
  const required = mods.filter(m => m.client === "required").length;
  const oversized = mods.filter(m => m.size > MAX_BATCH_BYTES && !matched.has(m.project)).length;
  const key = search.trim().toLowerCase();
  const showing = mods.filter(m => showMatched || !matched.has(m.project));
  const view = showing.filter(m => !key || [m.title, m.project, m.version].some(v => v.toLowerCase().includes(key)));
  const hiddenSelections = mods.filter(m => !showMatched && matched.has(m.project) && selected.has(m.project)).length;
  const visible = view.slice(page * PAGE, (page + 1) * PAGE);

  useLayoutEffect(() => () => active.current?.abort(), []);

  function toggle(project: string) {
    const next = new Set(selected);
    if (next.has(project)) next.delete(project);
    else next.add(project);
    setSelected(next);
  }

  async function inspect(get: (signal: AbortSignal) => File[] | Promise<File[]>) {
    if (active.current || disabled) return;
    const current = new AbortController();
    active.current = current;
    const { signal } = current;
    setChecking("读取本机文件…");
    setProblem("");
    try {
      const local = await get(signal);
      const result = await checkPlayerMods(manifest, local, signal, (i, n) => {
        if (!signal.aborted) setChecking("正在核对 " + i + " / " + n);
      });
      if (signal.aborted) return;
      if (result.unreadable.length) throw new CheckError("部分文件无法读取，暂未更改选择。请检查读取权限后重新核对。");
      const found = new Set(result.matches.filter(m => m.files.length > 0).map(m => m.mod.project));
      setMatched(found);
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
  const drop = useFileDrop(!disabled, dt => void inspect(signal => droppedMods(dt, signal)));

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
        <p>可选。拖入游戏的 <code>mods</code> 文件夹或 JAR，核对后只勾选缺少的必需项。</p>
      </div>
      <div className="pd-actions">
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
      </div>
      {checking && <div className="pd-actions"><span role="status">{checking}</span>
        <button type="button" onClick={() => active.current?.abort()}>取消核对</button></div>}
      {problem && <p role="alert">{problem}</p>}
      {checked && <div className="pd-split">
        <span role="status">漏选本机文件也会显示为缺少。</span>
        {!!matched.size && <button type="button" disabled={disabled} onClick={() => {
          setShowMatched(!showMatched);
          setPage(0);
        }}>{showMatched ? "隐藏已匹配项" : "查看已匹配项"}</button>}
      </div>}
    </section>
    <section className="pd-choose" aria-labelledby="pd-choose">
      <div className="pd-split">
        <h2 id="pd-choose">选择模组 <small>必需 {required} · 可选 {mods.length - required}</small></h2>
        {select && <button type="button" className="pd-quiet" disabled={disabled} onClick={select}>换一个包</button>}
      </div>
      {oversized > 0 && <p className="pd-warning">{oversized} 个文件超过 128 MiB，请从对应版本页手动下载。</p>}
      <div className="pd-split">
        <div className="pd-actions">
          <button type="button" disabled={disabled} onClick={() => setSelected(choose(mods, matched, false))}>{matched.size ? "只选缺少的必需项" : "只选必需"}</button>
          {required < mods.length && <button type="button" disabled={disabled} onClick={() => setSelected(choose(mods, matched, true))}>包含可选</button>}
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
    {network && <NetworkOptions {...network} disabled={disabled}
      batchSize={plan.groups.reduce((max, group) => Math.max(max, group.length), 0)} />}
    <section className="pd-order">
      <div>
        <h2 aria-live="polite">已选 {selected.size} 个 · {size(plan.total)}</h2>
        {hiddenSelections > 0 && <p>含 {hiddenSelections} 个手动勾选的已匹配项。</p>}
        {plan.groups.length > 1 && <p>分 {plan.groups.length} 批，每批最多 128 MiB。每批单独保存，可跳过失败项。</p>}
        {network?.cooldown.waiting && <p className="pd-wait">下载源繁忙。请等待 {network.cooldown.time} 后手动开始。</p>}
        <p id="pd-privacy">确认下载后，浏览器会从 <b>cdn.modrinth.com</b> 获取文件。不上传本机文件、核对结果或登录信息。</p>
        <p id="pd-offline">先用本地 JAR 或方屿保存的模组 ZIP 补齐。一次最多选 8 份 ZIP，重复的模组只保留一份。</p>
      </div>
      <div className="pd-actions pd-order-buttons">
        <LocalJars label="先用本地 JAR" offerArchive disabled={disabled || !plan.groups.length} description="pd-offline"
          onChoose={files => start(plan.groups, files)} />
        <button type="button" className="pd-primary" aria-describedby="pd-privacy" disabled={disabled || !plan.groups.length || network?.cooldown.waiting}
          onClick={() => start(plan.groups)}><IconDownload size={18} />{plan.groups.length > 1 ? "下载第 1 批" : "下载并校验"}</button>
      </div>
    </section>
  </>;
}
