import { useLayoutEffect, useRef } from "react";

export const receiptDocument = "player-receive.html";

// #get-pack remains shareable. Use a separate top-level document for
// the guest, so only it needs to allow a sandbox to save a blob in WebKit.
export function receiptRoute({ pathname, search, hash }: Pick<Location, "pathname" | "search" | "hash">) {
  const base = pathname.startsWith("/app/") || pathname === "/app" ? "/app/" : "/";
  const clean = !search && hash === "#get-pack";
  return base + receiptDocument + (clean ? "#get-pack" : "#get-pack-ignored");
}

export function ReceiveLink() {
  const moving = useRef(false);
  const next = receiptRoute(location);
  const fallback = location.pathname.endsWith("/" + receiptDocument);
  useLayoutEffect(() => {
    if (moving.current || fallback) return;
    moving.current = true;
    // Never send an accidental query to the next document as a referrer.
    if (location.search) history.replaceState(null, "", location.pathname + "#get-pack");
    location.replace(next);
  }, [next, fallback]);
  return <main className="pack-receive">
    {fallback ? <p role="alert">此站点缺少玩家领取页，请联系服主获取客户端包。领取码尚未使用。</p>
      : <p role="status">正在打开<a href={next} rel="noreferrer">玩家领取页</a>…</p>}
  </main>;
}
