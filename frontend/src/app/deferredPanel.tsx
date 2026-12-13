import { useEffect, useState, type ComponentType } from "react";
import { Button, Spinner } from "../components/primitives";

// Cache code only. Keep the shell, session data and navigation mounted even
// when the page is loading, a request fails, or the user immediately goes back.
export function deferredPanel<Props extends object>(
  load: () => Promise<ComponentType<Props>>,
  isActive?: (props: Props) => boolean,
) {
  let loaded: ComponentType<Props> | undefined;
  let pending: Promise<void> | undefined;
  function preload() {
    return pending ??= load().then(component => { loaded = component; }, () => { pending = undefined; });
  }
  function Panel(props: Props) {
    const [attempt, retry] = useState(0);
    const [failed, setFailed] = useState(false);
    const active = isActive?.(props) ?? true;
    const [Ready, setReady] = useState(() => active ? loaded : undefined);
    useEffect(() => {
      if (!active || Ready) return;
      let current = true;
      void preload().then(() => {
        if (!current) return;
        if (loaded) setReady(() => loaded);
        else setFailed(true);
      });
      return () => { current = false; };
    }, [active, attempt, Ready]);
    if (Ready) return <Ready {...props} />;
    if (!active) return null;
    if (failed) return <div className="center-block" role="alert">
      <p>页面加载失败，请检查管理器连接。</p>
      <Button onClick={() => { setFailed(false); retry(n => n + 1); }}>重新加载此页</Button>
    </div>;
    return <div className="center-block"><Spinner label="正在打开页面" /></div>;
  }
  return Object.assign(Panel, { preload });
}
