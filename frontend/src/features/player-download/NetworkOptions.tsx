import { useId } from "react";
import type { DownloadOptions } from "./engine";
import type { useSourceWait } from "./sourceWait";

export const defaultOptions: DownloadOptions = { connections: 2, retryInterrupted: false };
export type NetworkControl = {
  options: DownloadOptions;
  change: (options: DownloadOptions) => void;
  cooldown: ReturnType<typeof useSourceWait>;
};

type Props = NetworkControl & {
  disabled: boolean;
  live?: boolean;
  /** Largest pending batch in the next action, excluding verified files. */
  batchSize?: number;
  reordered?: boolean;
  dualEligible?: boolean;
  continuous?: boolean;
};

export function NetworkOptions({ options, change, disabled, live, batchSize = 0, reordered, dualEligible, continuous }: Props) {
  const name = useId();
  const hint = name + "-hint";
  const order = name + "-order";
  const dualHint = name + "-dual";
  const canQueue = !live && batchSize > 2;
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
      {live ? <div className="pd-flags pd-running-hint">
        {reordered && <small>本次大文件优先</small>}
        <small>{options.retryInterrupted ? "已开启断线续传" : "仅手动续传"}</small>
      </div> : <div className="pd-flags">
        {dualEligible && <label className="pd-retry">
          <input type="checkbox" checked={!!options.dual} disabled={disabled}
            aria-describedby={options.dual ? dualHint : undefined}
            onChange={e => change({ ...options, dual: e.currentTarget.checked })} />
          大文件双路
        </label>}
        {canQueue && <label className="pd-retry">
          <input type="checkbox" checked={!!options.largeFirst} disabled={disabled}
            aria-describedby={options.largeFirst ? order : undefined}
            onChange={e => change({ ...options, largeFirst: e.currentTarget.checked })} />
          大文件优先
        </label>}
        <label className="pd-retry">
          <input type="checkbox" checked={options.retryInterrupted} disabled={disabled}
            aria-describedby={options.retryInterrupted ? hint : undefined}
            onChange={e => change({ ...options, retryInterrupted: e.currentTarget.checked })} />
          中断时自动续传
        </label>
      </div>}
    </div>
    {!live && dualEligible && options.dual && <small id={dualHint}>
      {options.connections === 1 ? "当前只有一条连接。选择同时下载 2 个或 4 个后才能分段。"
        : continuous ? "有空闲连接时，尝试将至少 4 MiB 的文件分成两段。暂停后两段进度只保留在本页。"
        : "有空闲连接时，尝试将至少 4 MiB 的文件分成两段。暂停后可保存两段进度。如果前后都还没下完，继续时也能双路补齐。"}
    </small>}
    {canQueue && options.largeFirst && <small id={order}>
      {options.connections === 1 ? "单个下载按清单顺序。选择同时下载 2 个或 4 个后，可优先下载大文件。"
        : batchSize <= options.connections ? "所有文件都能同时开始，这次无需排队。"
          : "并行下载时，剩余数据多的文件先开始。只调整本批的请求顺序，清单和 ZIP 顺序不变。"}
    </small>}
    {!live && options.retryInterrupted && <small id={hint}>
      只重试有可用断点的文件。中断约 2 秒后重连，每个文件一次，每次开始或继续最多重连 4 次。
    </small>}
  </div>;
}
