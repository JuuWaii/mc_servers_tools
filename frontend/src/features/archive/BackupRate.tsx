import { useEffect, useRef, useState } from "react";
import { formatBytes } from "../../components/primitives";
import { createMeter, duration } from "../player-download/meter";
import type { BackupProgress } from "./backup-export";

// Keep the clock on this row only. A pause, retry or finish unmounts
// the sample window, so no restored prefix can look like new traffic.
export function BackupRate({ progress }: { progress: BackupProgress & { cancelling?: boolean } }) {
  const { received, total, control, resumedFrom = 0 } = progress;
  if (progress.cancelling || progress.finishing || progress.reconnect ||
    (control && control.state !== "ready") || received <= resumedFrom ||
    (total !== null && received >= total)) return null;
  return <CurrentRate key={resumedFrom} received={received} total={total} />;
}

function CurrentRate({ received, total }: Pick<BackupProgress, "received" | "total">) {
  const latest = useRef({ received, total });
  const [label, setLabel] = useState("");
  useEffect(() => { latest.current = { received, total }; }, [received, total]);
  useEffect(() => {
    const meter = createMeter(latest.current.received);
    const timer = window.setInterval(() => {
      const { received, total } = latest.current;
      const { bytesPerSecond, secondsLeft } = meter(received, total === null ? null : total - received);
      if (bytesPerSecond === null) setLabel("");
      else if (bytesPerSecond === 0) setLabel("等待新数据…");
      else setLabel(formatBytes(bytesPerSecond) + "/s" + (secondsLeft ? " · 约剩 " + duration(secondsLeft) : ""));
    }, 500);
    return () => window.clearInterval(timer);
  }, []);
  return label ? <small aria-live="off" className="archive-export__rate">{label}</small> : null;
}
