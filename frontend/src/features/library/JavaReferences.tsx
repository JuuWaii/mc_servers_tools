import { useEffect, useState } from "react";
import type { ApiClient } from "../../api/client";
import type { RuntimeRecord, RuntimeReferences } from "../../api/types";
import { routeToHash } from "../../app/router";
import { Dialog } from "../../components/dialog";
import { Button, Spinner } from "../../components/primitives";
import { JavaSwitch, switchTargets } from "./JavaSwitch";
import "./runtime-references.css";

const instanceId = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const pageSize = 8;

// Never offer a link from an ambiguous response or a different Java.
function valid(value: RuntimeReferences, id: string) {
  if (value?.runtimeId !== id || !Number.isSafeInteger(value.total) || value.total < 0 ||
      !Array.isArray(value.items) || value.items.length !== Math.min(100, value.total)) return false;
  const seen = new Set<string>();
  for (const row of value.items) {
    if (!row || typeof row.instanceId !== "string" || !instanceId.test(row.instanceId) ||
        seen.has(row.instanceId.toLowerCase()) || typeof row.name !== "string" || !row.name.trim() ||
        typeof row.mcVersion !== "string" || !row.mcVersion.trim() ||
        typeof row.configured !== "boolean" || typeof row.running !== "boolean" ||
        (!row.configured && !row.running)) return false;
    seen.add(row.instanceId.toLowerCase());
  }
  return true;
}

type ReferencesProps = {
  api: ApiClient;
  runtime: RuntimeRecord;
  switchOptions?: RuntimeRecord[];
  reload: () => void;
  onNotify: (message: string) => void;
};

export function JavaReferences(props: ReferencesProps) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="linkish" onClick={() => setOpen(true)}
      aria-haspopup="dialog">查看引用实例</button>
    {open && <ReferenceDialog {...props} close={() => setOpen(false)} />}
  </>;
}

function ReferenceDialog({ api, runtime, switchOptions, reload, onNotify, close }: ReferencesProps & { close: () => void }) {
  const [switching, setSwitching] = useState(false);
  const [data, setData] = useState<RuntimeReferences>();
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    void (async () => {
      try {
        const result = await api.runtimeReferences(runtime.id, signal);
        if (signal.aborted) return;
        if (!valid(result, runtime.id)) throw new Error();
        setData(result);
      } catch {
        if (!signal.aborted) setFailed(true);
      }
    })();
    return () => controller.abort();
  }, [api, runtime.id, revision]);

  const targets = data && switchOptions && data.items.some(item => item.configured)
    ? switchTargets(runtime, switchOptions) : [];
  const refresh = () => {
    setSwitching(false);
    setData(undefined);
    setFailed(false);
    setRevision(value => value + 1);
  };
  if (switching && data && targets.length) return <JavaSwitch
    api={api} runtime={runtime} targets={targets} references={data} back={refresh} close={close}
    finish={message => { close(); reload(); onNotify(message); }} />;

  return <Dialog open title="哪些实例在用这份 Java？" onClose={close}
    description={runtime.vendor + " " + runtime.version + " · " + runtime.arch}
    footer={<>
      {targets.length > 0 && <Button variant="secondary" onClick={() => setSwitching(true)}>更换下次启动的 Java</Button>}
      <Button variant="secondary" disabled={!data && !failed} onClick={refresh}>重新查看</Button>
      <Button variant="ghost" onClick={close}>关闭</Button>
    </>}>
    {data ? <References data={data} close={close} /> : failed ?
      <p role="alert">读不到引用实例。请刷新 Java 列表并检查全局管理权限。</p> :
      <Spinner label="正在查找引用实例" />}
  </Dialog>;
}

function References({ data, close }: { data: RuntimeReferences; close: () => void }) {
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(pageSize);
  const needle = query.trim().toLowerCase();
  const match = data.items.filter(item =>
    !needle || [item.name, item.instanceId, item.mcVersion].some(field => field.toLowerCase().includes(needle)));
  return <div className="runtime-uses">
    <strong role="status">{data.total ? data.total + " 个实例正在引用" : "未查到当前引用"}</strong>
    <p>只列出当前绑定和后台登记的服务端进程。同一实例只列一次。历史记录也可能阻止回收，请以「回收预检」为准。</p>
    {data.total > data.items.length && <p>当前只显示前 {data.items.length} 个实例，搜索也仅限这些结果。</p>}
    {data.items.length > pageSize && <input type="search" aria-label="在引用实例中搜索" placeholder="搜索名称、游戏版本或实例 ID"
      className="field__input" value={query} onChange={event => { setQuery(event.target.value); setLimit(pageSize); }} />}
    {data.total > 0 && !match.length && <p role="status">没有匹配的实例。</p>}
    {match.length > 0 && <ul>
      {match.slice(0, limit).map(item => (
        <li key={item.instanceId}>
          <div>
            <b>{item.name}</b>
            <small>Minecraft {item.mcVersion} · {item.instanceId.slice(-8)}</small>
            <span>{item.configured && item.running ? "当前进程和下次启动" :
              item.configured ? "下次启动" : "仅当前进程"}</span>
          </div>
          <a aria-label={"查看 " + item.name + " 的 Java 绑定"}
            href={routeToHash({ kind: "instance", id: item.instanceId, tab: "overview", focus: { kind: "java" } })}
            onClick={event => {
              if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) close();
            }}>查看绑定</a>
        </li>
      ))}
    </ul>}
    {match.length > limit && <Button variant="ghost" onClick={() => setLimit(limit + pageSize)}>
      继续查看（剩 {match.length - limit} 个）
    </Button>}
    {data.total > 0 && <p>更换绑定只影响下次启动。当前进程仍使用启动时的 Java。</p>}
  </div>;
}
