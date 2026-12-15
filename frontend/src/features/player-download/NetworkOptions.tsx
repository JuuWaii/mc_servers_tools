import { useId } from "react";
import type { DownloadOptions } from "./engine";
import type { useSourceWait } from "./sourceWait";

export const defaultOptions: DownloadOptions = { connections: 2, retryInterrupted: false };
export type NetworkControl = {
  options: DownloadOptions;
  change: (options: DownloadOptions) => void;
  cooldown: ReturnType<typeof useSourceWait>;
};

export function NetworkOptions({ options, change, disabled, live }: NetworkControl & { disabled: boolean; live?: boolean }) {
  const name = useId();
  const hint = name + "-hint";
  return <div className="pd-options">
    <div className="pd-options-line">
      <div className="pd-connections" role="radiogroup" aria-label="同时下载的文件数">
        <span>同时下载</span>
        <div className="pd-segments">
          {([1, 2, 4] as const).map(connections => <label key={connections}>
            <input type="radio" name={name} value={connections} disabled={disabled}
              checked={connections === options.connections} onChange={() => change({ ...options, connections })} />
            <span>{connections} 个</span>
          </label>)}
        </div>
      </div>
      {live ? <small className="pd-running-hint">{options.retryInterrupted ? "已开启断线续传" : "仅手动续传"}</small>
        : <label className="pd-retry">
        <input type="checkbox" checked={options.retryInterrupted} disabled={disabled}
          aria-describedby={options.retryInterrupted ? hint : undefined}
          onChange={e => change({ ...options, retryInterrupted: e.currentTarget.checked })} />
        中断时自动续传
      </label>}
    </div>
    {!live && options.retryInterrupted && <small id={hint}>
      只重试有可用断点的文件。中断约 2 秒后重连，每个文件一次，每次开始或继续最多重连 4 次。
    </small>}
  </div>;
}
