import { formatBytes } from "../../components/primitives";
import type { Selection } from "./releaseSelection";
import "./release-picker.css";

const groups = [["release", "正式版"], ["beta", "Beta 测试版"], ["alpha", "Alpha 预览版"]] as const;
const date = (timestamp: string) => new Date(timestamp).toLocaleDateString("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit",
});

export function ReleasePicker({ selection, disabled = false, onPick }: {
  selection: Selection; disabled?: boolean; onPick: (version: string) => void;
}) {
  const { selected, item } = selection;
  if (!selected || !item.compatibleVersions) return null;
  const list = item.compatibleVersions;
  const ambiguous = (version: string) => list.filter(row => row.version === version).length > 1;
  const channel = groups.find(([key]) => key === selected.channel)?.[1];
  return <div className="release-picker">
    <div className="release-picker__head">
      <span>安装版本</span>
      <span>{list.length} 个兼容版本{item.versionsTruncated ? " · 仅列出部分版本" : ""}</span>
    </div>
    {list.length > 1 ? <select aria-label="安装版本" className="field__input" value={selected.id}
      disabled={disabled} onChange={event => onPick(event.target.value)}>
      {groups.map(([key, label]) => {
        const options = list.filter(row => row.channel === key);
        return options.length ? <optgroup key={key} label={label}>{options.map(row =>
          <option value={row.id} key={row.id}>{row.version}{ambiguous(row.version) ? " · " + row.id : ""}</option>
        )}</optgroup> : null;
      })}
    </select> : <strong><bdi>{selected.version}</bdi></strong>}
    <p className="release-picker__meta"><span data-channel={selected.channel}>{channel}</span>
      <time dateTime={selected.publishedAt}>{date(selected.publishedAt)}</time>
      <span>{formatBytes(selected.size)}</span>
    </p>
    {selected.channel !== "release" && <p role="status">这是测试版本，可能与其他组件不兼容。建议先在服务器副本上试用。</p>}
  </div>;
}

export function UnlistedWarning({ channel }: { channel: unknown }) {
  return channel === "beta" || channel === "alpha"
    ? <p className="release-picker__warning" role="status">{channel === "beta" ? "Beta 测试版" : "Alpha 预览版"}，建议先在服务器副本上试用。</p>
    : null;
}
