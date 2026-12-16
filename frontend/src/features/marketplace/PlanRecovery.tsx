import { ApiError } from "../../api/errors";
import { IconAlert, IconRefresh } from "../../components/icons";
import { Button, ErrorState } from "../../components/primitives";
import { deniedCatalogRead, metadataProblem, retryTime, WaitingForCatalog } from "./catalogWait";
import "../transfers/catalog-recovery.css";

// Only a failed read can be retried here. Never pass an install, upgrade
// submission or a new version selection to this component.
export function PlanRecovery({ error, action, retry, until, disabled }: {
  error: unknown; action: string; retry?: () => void; until: number; disabled?: boolean;
}) {
  if (deniedCatalogRead(error)) return <ErrorState error={error} compact />;
  const details = metadataProblem(error);
  const blocked = disabled || !!until;
  if (!details && !(error instanceof WaitingForCatalog) && !until) {
    return <ErrorState error={error} compact onRetry={disabled ? undefined : retry} />;
  }
  return <section className="catalog-recovery" aria-label="Modrinth 来源提示">
    <div className="catalog-recovery__copy" role="alert">
      <IconAlert size={17} />
      <div>
        <strong>{details ? "Modrinth · 未能读取" + details.step : "未能核对 Modrinth 版本"}</strong>
        {details && <p>{details.hint}</p>}
        {until > 0 && <p>{retryTime(until)}不会自动安装。</p>}
      </div>
    </div>
    {retry && <div className="catalog-recovery__actions">
      <Button variant="secondary" disabled={blocked} onClick={retry}>
        <IconRefresh size={14} /> {action}
      </Button>
    </div>}
    {error instanceof ApiError && <details>
      <summary>请求信息</summary>
      <p>方屿接口 HTTP {error.status}{/^[A-Z0-9_]{1,72}$/.test(error.code) && " · " + error.code}</p>
      {error.requestId && /^[a-zA-Z0-9_-]{1,88}$/.test(error.requestId) && <p>请求 ID <code>{error.requestId}</code></p>}
    </details>}
  </section>;
}
