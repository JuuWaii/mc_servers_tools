import { useState } from "react";
import type { ApiClient } from "../../api/client";
import type { InstanceDetail, RestoreBlocker, RestoreReviewWorld, RestoreSpace } from "../../api/types";
import { useAsync } from "../../app/hooks";
import { Dialog } from "../../components/dialog";
import { Banner, Button, Spinner, formatBytes } from "../../components/primitives";

const blockerText: Record<RestoreBlocker, readonly [string, string]> = {
  permission: ["当前会话无恢复权限", "请让有操作权限的管理者审核并恢复。"],
  stop: ["尚未确认停服", "请在概览停止实例，确认服务器退出后重新检查。"],
  pending: ["上次恢复尚未确认", "请到实例概览核对恢复结果，并保留所有现场文件。"],
  target: ["无法确认目标世界", "请核对实例中的世界，再重新检查。"],
  backup: ["无法读取备份或校验清单", "请刷新历史，或选择另一份可用备份。"],
  incompatible: ["备份与目标版本不兼容", "请选择与该实例游戏、核心和加载器兼容的备份。"],
  space: ["剩余空间不足", "请释放磁盘空间，再重新检查。"],
  "space-unknown": ["无法估算所需空间", "请检查世界及备份磁盘是否可访问，再重新检查。"],
};
const comparisonLabels: Record<string, string> = {
  gameVersion: "游戏版本", "core.type": "核心类型", "core.version": "核心版本",
  "core.loader": "加载器", "core.loaderVersion": "加载器版本", javaRuntimeId: "Java 运行时",
  "world.dataVersion": "世界数据版本",
};

function date(value: number | null) {
  return value ? new Date(value).toLocaleString("zh-CN") : "未记录";
}

function worldVersion(world: RestoreReviewWorld) {
  return [world.worldVersion, world.dataVersion != null ? `数据版本 ${world.dataVersion}` : null].filter(Boolean).join(" · ") || "未记录";
}

function worldCore(world: RestoreReviewWorld) {
  return [world.core.type, world.core.version, world.core.loader, world.core.loaderVersion].filter(Boolean).join(" · ") || "未记录";
}

function spaceText(space: RestoreSpace) {
  return `需要约 ${formatBytes(space.requiredBytes)}，当前可用 ${formatBytes(space.availableBytes)}`;
}

export function RestoreBackupDialog({ api, instance, backupId, blocked, busy, error, onResetError, onClose, onConfirm }: {
  api: ApiClient;
  instance: InstanceDetail;
  backupId: string;
  blocked: boolean;
  busy: boolean;
  error: string | null;
  onResetError: () => void;
  onClose: () => void;
  onConfirm: (revision: string) => void;
}) {
  const [refreshKey, setRefreshKey] = useState(0);
  const [check] = useAsync(async () => {
    const { review } = await api.reviewBackupRestore(instance.id, backupId);
    if (review.backupId !== backupId || !Array.isArray(review.blockers)) throw new Error("备份已变化");
    return { review, refreshKey, state: instance.state, blocked };
  }, [api, instance.id, backupId, refreshKey, instance.state, blocked]);
  const match = check.data?.refreshKey === refreshKey && check.data.state === instance.state && check.data.blocked === blocked;
  const review = check.status === "success" && match ? check.data?.review : null;
  const revision = !blocked && instance.state === "stopped" && !error && review?.canRestore && !review.blockers.length
    && /^[a-f0-9]{64}$/.test(review.revision ?? "") ? review.revision : null;
  const reload = () => {
    setRefreshKey(key => key + 1);
    onResetError();
  };

  return <Dialog open title="恢复备份" description="核对备份和目标世界后再确认。恢复需要停服。" destructive
    onClose={() => { if (!busy) onClose(); }}
    footer={<>
      <Button data-cancel="true" disabled={busy} onClick={onClose}>取消</Button>
      <Button disabled={busy} onClick={reload}>重新检查</Button>
      <Button variant="danger" disabled={!revision || busy} onClick={() => { if (revision) onConfirm(revision); }}>{busy ? "恢复中…" : "确认恢复"}</Button>
    </>}>
    {check.status === "error" ? <Banner tone="warning" role="alert">无法读取恢复方案。请检查连接，再重新检查。</Banner> : null}
    {!review && check.status !== "error" ? <Spinner label="正在检查恢复方案" /> : null}
    {review ? <>
      {review.blockers.map(reason => {
        const [title, next] = blockerText[reason] ?? ["无法确认恢复条件", "请重新检查恢复方案。"];
        return <Banner key={reason} tone="warning"><strong>{title}</strong><p>{next}</p></Banner>;
      })}
      {blocked && !review.blockers.includes("pending") ? <Banner tone="warning">{blockerText.pending.join("。")}</Banner> : null}
      <div className="archive-review__comparison">
        <section>
          <h3>备份来源</h3>
          <dl>
            <dt>世界</dt><dd>{review.source.name ?? "历史名称未记录"}</dd>
            <dt>备份时间</dt><dd>{date(review.source.createdAtMs)}</dd>
            {review.source.importedAtMs ? <><dt>导入时间</dt><dd>{date(review.source.importedAtMs)}</dd></> : null}
            <dt>游戏版本</dt><dd>{review.source.gameVersion ?? "未记录"}</dd>
            <dt>核心</dt><dd>{worldCore(review.source)}</dd>
            <dt>世界版本</dt><dd>{worldVersion(review.source)}</dd>
            <dt>备份大小</dt><dd>{review.source.sizeBytes != null ? formatBytes(review.source.sizeBytes) : "未记录"}{review.source.fileCount != null ? ` · ${review.source.fileCount} 个文件` : ""}</dd>
          </dl>
        </section>
        <section>
          <h3>恢复目标</h3>
          <dl>
            <dt>实例</dt><dd>{instance.name}</dd>
            <dt>世界</dt><dd><span>{review.target.name ?? "未确认"}</span>{review.target.folderName && review.target.folderName !== review.target.name ? <small className="field-hint"> · {review.target.folderName}</small> : null}{review.target.present === false ? "（当前缺失）" : ""}</dd>
            <dt>游戏版本</dt><dd>{review.target.gameVersion ?? "未记录"}</dd>
            <dt>核心</dt><dd>{worldCore(review.target)}</dd>
            <dt>世界版本</dt><dd>{worldVersion(review.target)}</dd>
            <dt>实例状态</dt><dd>{review.mustStop ? "需要确认停服" : "已确认停服"}</dd>
            <dt>现有世界</dt><dd>{review.target.protectBeforeRestore === true ? "替换前自动备份" : review.target.protectBeforeRestore === false ? "将在原位置恢复" : "等待确认"}</dd>
          </dl>
        </section>
      </div>
      {review.space ? <section className="archive-review__space">
        <h3>磁盘空间估算</h3>
        <p>{review.space.shared ? "恢复与保护备份" : "恢复文件"} · {spaceText(review.space.stage)}</p>
        {review.space.protection ? <p>保护备份 · {spaceText(review.space.protection)}</p> : null}
        <p className="field-hint">开始恢复后会重新检查空间，并校验全部备份文件。</p>
      </section> : null}
      {review.differences.length ? <ul className="archive-review__differences" aria-label="版本差异">{review.differences.map((item, index) => <li key={index}>
        {comparisonLabels[item.field.replace(/^snapshot\.meta\./, "")] ?? "备份记录"}
        {item.source != null || item.target != null ? ` · 备份 ${item.source ?? "未记录"} / 目标 ${item.target ?? "未记录"}` : ""}
        {item.kind === "meta-row-disagreement" ? " · 备份记录不一致" : null}
      </li>)}</ul> : null}
      {review.canRestore && review.warnings.some(warning => warning.field === "core.version") ? <p className="field-hint">部分核心构建版本未记录。</p> : null}
    </> : null}
    {error ? <Banner tone="warning" role="alert">{error}</Banner> : null}
    {busy ? <p role="status">正在恢复，请等待确认结果。</p> : null}
  </Dialog>;
}
