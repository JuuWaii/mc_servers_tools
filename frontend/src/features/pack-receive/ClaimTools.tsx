import { useLayoutEffect, useRef, useState } from "react";
import { Dialog } from "../../components/dialog";
import { Button } from "../../components/primitives";
import { readLocalFile } from "../client-pack/compare";
import { playerPath, requestPack } from "../player-download/claim";
import type { VerifiedPack } from "./transport";

type Props = { file: VerifiedPack; onClose: () => void };

export function ClaimTools({ file, onClose }: Props) {
  const frame = useRef<HTMLIFrameElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const [phase, setPhase] = useState<"loading" | "ready" | "failed">("loading");
  const [pending, setPending] = useState(false);
  const [leaving, setLeaving] = useState(false);

  useLayoutEffect(() => {
    title.current?.focus();
    const child = frame.current;
    const reader = new AbortController();
    let port: MessagePort | undefined;
    let closed = false;
    let loaded = false;
    const timer = window.setTimeout(fail, 15_000);

    function close() {
      closed = true;
      reader.abort();
      window.clearTimeout(timer);
      window.removeEventListener("message", connect);
      if (port) {
        port.onmessage = null;
        port.close();
      }
    }
    function fail() {
      if (closed || loaded) return;
      close();
      setPhase("failed");
    }

    async function connect(event: MessageEvent) {
      // Only our own opaque frame can submit this one-use return port.
      // Never send a pack via a window target that could navigate elsewhere.
      if (closed || port || !child?.contentWindow || event.source !== child.contentWindow ||
          event.origin !== "null" || event.data !== requestPack || event.ports.length !== 1) return;
      port = event.ports[0]!;
      window.removeEventListener("message", connect);
      try {
        const bytes = await readLocalFile(file.blob, reader.signal);
        if (closed || frame.current !== child) return;
        port.onmessage = ({ data }) => {
          if (closed) return;
          if (!loaded) {
            if (data !== "loaded") return fail();
            window.clearTimeout(timer);
            loaded = true;
            setPhase("ready");
          } else if (data === "pending" || data === "idle") setPending(data === "pending");
        };
        port.postMessage({ name: file.name, bytes }, [bytes]);
      } catch {
        fail();
      }
    }
    window.addEventListener("message", connect);
    return close;
  }, [file]);

  return <main className="claim-tools" aria-labelledby="tools-title">
    <header>
      <h1 id="tools-title" ref={title} tabIndex={-1}>已领取的客户端包</h1>
      <Button onClick={() => pending ? setLeaving(true) : onClose()}>返回领取结果</Button>
    </header>
    {phase === "loading" && <p role="status">正在本机读取已领取的清单…</p>}
    {phase === "failed" ? <p role="alert">无法打开模组工具。请返回领取结果保存客户端包，再用兼容的启动器导入。无需重新领取。</p>
      : <iframe hidden={phase !== "ready"} title="核对和下载玩家模组" ref={frame} src={playerPath}
          sandbox="allow-scripts allow-downloads"
          referrerPolicy="no-referrer" />}
    <Dialog open={leaving} destructive title="离开模组下载？" onClose={() => setLeaving(false)}
      description="离开会结束本批下载，丢弃续传进度和未保存的文件。已保存的文件不受影响，你仍可再次打开这份清单。"
      footer={<>
        <Button data-cancel="true" onClick={() => setLeaving(false)}>留在下载页</Button>
        <Button variant="danger" onClick={onClose}>结束并返回</Button>
      </>} />
  </main>;
}
