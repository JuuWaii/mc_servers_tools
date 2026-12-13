import type { OperationRecord } from "../../api/types";
import { formatBytes } from "../../components/primitives";
import { installerStage } from "./installerFeedback";
import "./installer-progress.css";

function count(value?: number): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0;
}

// Operations merge progress across phases. Only the two transfer phases
// own byte counters. A library index identifies the current input, not the
// number finished, and its bytes include verified local copies.
export function InstallerProgress({ operation, connectionNotice }: {
  operation: OperationRecord; connectionNotice: string | null;
}) {
  const { phase, bytes, done, total, attempt, libraryIndex, libraryCount } = operation.progress ?? {};
  const transfer = phase === "download" || phase === "downloading";
  const libraries = phase === "downloading" && Boolean(libraryIndex || libraryCount);
  const indexed = libraries && count(libraryIndex) && count(libraryCount) && libraryIndex > 0 && libraryIndex <= libraryCount;
  const label = libraries ? "正在准备启动依赖"
    : phase === "downloading" ? "正在下载 Mojang 原版服务端" : installerStage(operation.kind, phase);
  const amount = bytes ?? done;
  const size = transfer && count(total) && total > 0 ? total : undefined;
  const current = transfer && count(amount) && (size === undefined || amount <= size) ? amount : undefined;
  const measured = current !== undefined && size !== undefined;
  const percent = measured ? Math.floor(current / size * 100) : null;
  return <div className="installer-progress">
    <p role="status">
      {label}
      {indexed && <span>第 {libraryIndex} / {libraryCount} 项</span>}
      {transfer && count(attempt) && attempt > 1 && <span>{indexed && "本项"}第 {attempt} 次尝试</span>}
      {current !== undefined && <span className="installer-progress__bytes">
        {percent !== null && percent + "% · "}{formatBytes(current)}{size !== undefined && " / " + formatBytes(size)}
      </span>}
    </p>
    {measured && <progress aria-label={libraries ? "启动依赖已处理字节" : phase === "download" ? "官方安装器下载进度" : "原版服务端下载进度"}
      value={current} max={size} />}
    {libraries && <p>进度包含下载和本地处理的字节。已下载的文件通过校验后可在本地复用。</p>}
    {operation.cancellable === false && <p>当前阶段不可取消</p>}
    {connectionNotice && <p>{connectionNotice}</p>}
  </div>;
}
