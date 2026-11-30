// 全局概览：真实实例列表 + 创建入口 + 错误/空/加载状态。
import type { InstanceSummary, Meta } from "../../api/types";
import { coreLabel } from "../../api/client";
import type { AsyncState } from "../../app/hooks";
import { EmptyState, ErrorState, StatusPill, formatRelative, Spinner } from "../../components/primitives";
import { IconPlus, IconRefresh } from "../../components/icons";
import { Button } from "../../components/primitives";

export function InstancesPage({
  meta,
  instances,
  reload,
  onOpen,
  onCreate,
  onCreatePrompt,
}: {
  meta: Meta | null;
  instances: AsyncState<{ items: InstanceSummary[]; nextCursor: string | null }>;
  reload: () => void;
  onOpen: (id: string) => void;
  onCreate: () => void;
  onCreatePrompt: string | null;
}) {
  const loaded = instances.status === "success" && instances.data !== null;
  const items = instances.data?.items ?? [];
  const running = items.filter((item) => item.state !== "stopped" && item.state !== "crashed").length;
  const crashed = items.filter((item) => item.state === "crashed").length;
  const stopped = items.length - running - crashed;
  const canCreate = (meta?.capabilities.instances.create ?? false) && loaded;
  const stat = (value: number) => (loaded ? String(value) : "—");

  return (
    <section className="page" aria-labelledby="page-title">
      <header className="page__header">
        <div>
          <h1 id="page-title" className="page__title">
            实例概览
          </h1>
          <p className="page__subtitle">所有受管理的服务器实例；数据来自本机后端，未连接时不显示任何虚构内容。</p>
        </div>
        <div className="page__actions">
          <Button onClick={reload} variant="ghost" title="刷新列表（不会重启任何服务器）">
            <IconRefresh size={14} /> 刷新
          </Button>
          <Button
            onClick={onCreate}
            variant="primary"
            disabled={!canCreate}
            disabledReason="后端能力矩阵 instances.create=false，当前版本不能创建实例"
          >
            <IconPlus size={14} /> 新建实例
          </Button>
        </div>
      </header>

      {onCreatePrompt ? (
        <p className="inline-note" role="status">
          {onCreatePrompt}
        </p>
      ) : null}

      <div className="stat-row" aria-label="实例状态统计">
        <div className="stat">
          <span className="stat__value">{stat(items.length)}</span>
          <span className="stat__label">实例总数</span>
        </div>
        <div className="stat">
          <span className="stat__value">{stat(running)}</span>
          <span className="stat__label">运行中</span>
        </div>
        <div className="stat">
          <span className="stat__value">{stat(stopped)}</span>
          <span className="stat__label">已停止</span>
        </div>
        <div className="stat">
          <span className={`stat__value ${loaded && crashed > 0 ? "stat__value--danger" : ""}`}>{stat(crashed)}</span>
          <span className="stat__label">异常</span>
        </div>
      </div>

      {instances.status === "loading" && !instances.data ? (
        <div className="center-block">
          <Spinner label="正在加载实例列表" />
        </div>
      ) : null}

      {instances.status === "error" ? (
        <div>
          <ErrorState error={instances.error} onRetry={reload} />
          <p className="inline-note" role="status">
            列表尚未获取成功，因此统计显示「—」而不是 0；这不是「没有实例」。
          </p>
        </div>
      ) : null}

      {instances.status !== "error" && instances.data && items.length === 0 ? (
        <EmptyState
          title="还没有实例"
          description="创建第一个实例后，可以在这里查看状态、版本与端口。M1 后端支持创建/列表/详情，启停与终端由后续任务实现。"
          action={
            <Button variant="primary" onClick={onCreate} disabled={!canCreate} disabledReason="后端能力矩阵不支持创建实例">
              <IconPlus size={14} /> 新建实例
            </Button>
          }
        />
      ) : null}

      {items.length > 0 ? (
        <div className="instance-grid">
          {items.map((instance) => (
            <article key={instance.id} className="instance-card">
              <button type="button" className="instance-card__main" onClick={() => onOpen(instance.id)}>
                <div className="instance-card__head">
                  <span className="instance-card__name">{instance.name}</span>
                  <StatusPill state={instance.state} reason={instance.stateReason} />
                </div>
                <dl className="instance-card__facts">
                  <div>
                    <dt>核心</dt>
                    <dd>{coreLabel(instance)}</dd>
                  </div>
                  <div>
                    <dt>游戏版本</dt>
                    <dd>{instance.mcVersion}</dd>
                  </div>
                  <div>
                    <dt>端口</dt>
                    <dd>{instance.port}</dd>
                  </div>
                  <div>
                    <dt>创建</dt>
                    <dd>{formatRelative(instance.createdAtMs)}</dd>
                  </div>
                </dl>
                <p className="instance-card__path" title={instance.isolation?.rootDir ?? instance.rootDir}>
                  数据根目录：{instance.isolation?.rootDir ?? instance.rootDir}
                </p>
              </button>
            </article>
          ))}
        </div>
      ) : null}

      <p className="page__footnote">
        指标（CPU/RSS/TPS 等）只显示后端真实提供的值；无来源时显示「暂无数据」，不以 0 或估算值代替。
      </p>
    </section>
  );
}
