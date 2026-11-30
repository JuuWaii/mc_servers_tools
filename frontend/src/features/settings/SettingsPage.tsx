// 设置：主题、安全与生命周期语义、后端信息。token 不落 localStorage 的原则写在这里。
import type { Meta } from "../../api/types";
import type { ApiClient } from "../../api/client";
import type { ThemeChoice } from "../../app/theme";
import { Banner, Button } from "../../components/primitives";
import { IconCheck, IconMoon, IconSun } from "../../components/icons";
import { AiSettingsPanel } from "./AiSettingsPanel";

export function SettingsPage({
  api,
  meta,
  themeChoice,
  onThemeChange,
  auth,
  onAiSettingsChanged,
}: {
  api: ApiClient;
  meta: Meta | null;
  themeChoice: ThemeChoice;
  onThemeChange: (choice: ThemeChoice) => void;
  auth: { hasToken: boolean; onOpenToken: () => void; onClearToken: () => void };
  onAiSettingsChanged: () => void;
}) {
  return (
    <section className="page" aria-labelledby="settings-title">
      <header className="page__header">
        <div>
          <h1 id="settings-title" className="page__title">
            设置
          </h1>
          <p className="page__subtitle">外观、会话与安全边界说明。</p>
        </div>
      </header>

      <h2 className="section-title">外观</h2>
      <fieldset className="fieldset">
        <legend className="fieldset__legend">主题</legend>
        <div className="segmented" role="radiogroup" aria-label="主题">
          {(
            [
              { value: "system", label: "跟随系统" },
              { value: "light", label: "亮色", icon: <IconSun size={14} /> },
              { value: "dark", label: "暗色", icon: <IconMoon size={14} /> },
            ] as const
          ).map((option) => (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={themeChoice === option.value}
              className={themeChoice === option.value ? "segmented__item segmented__item--active" : "segmented__item"}
              onClick={() => onThemeChange(option.value)}
            >
              {"icon" in option ? option.icon : null}
              {option.label}
            </button>
          ))}
        </div>
        <p className="field-hint">对比度按 WCAG 复算（tests/ui/check-contrast.mjs，52 项），焦点环在亮暗主题均 ≥3:1。</p>
      </fieldset>

      <AiSettingsPanel api={api} onChanged={onAiSettingsChanged} />

      <h2 className="section-title">连接与认证</h2>
      <dl className="facts-grid">
        <div className="fact">
          <dt>当前地址</dt>
          <dd className="mono">{typeof window !== "undefined" ? window.location.origin : "—"}</dd>
        </div>
        <div className="fact">
          <dt>认证方式</dt>
          <dd>{auth.hasToken ? "本页内存中的会话令牌（Bearer）" : "由桌面壳或本机联调代理在请求层注入；也可在本页输入"}</dd>
        </div>
        <div className="fact">
          <dt>令牌存储</dt>
          <dd>仅内存；不写 localStorage/sessionStorage/URL，刷新后需重新提供</dd>
        </div>
      </dl>
      <div className="gate-card__actions">
        <Button variant="secondary" onClick={auth.onOpenToken}>
          输入 / 更换会话令牌
        </Button>
        {auth.hasToken ? (
          <Button variant="ghost" onClick={auth.onClearToken}>
            清除内存中的令牌
          </Button>
        ) : null}
      </div>

      <h2 className="section-title">会话与令牌</h2>
      <ul className="plain-list">
        <li>
          <IconCheck size={14} /> 本前端不在 JS 中保存 token，也不写入 localStorage/sessionStorage/URL。
        </li>
        <li>
          <IconCheck size={14} /> 本机联调由 Vite 代理注入 Authorization；桌面壳由 WKUserScript 仅对后端同源请求注入，导航到外部地址/新窗口不会携带令牌。
        </li>
        <li>
          <IconCheck size={14} /> 后端默认仅监听本机。远程面板需要管理员配置 HTTPS 并启用配对。
        </li>
      </ul>

      <h2 className="section-title">生命周期</h2>
      <Banner tone="info">
        关闭本窗口/浏览器页面只会断开界面与事件订阅，不会停止守护进程，也不会停止任何 Minecraft 实例。「停止服务」是独立的管理动作，需要二次确认与审计。
      </Banner>

      <h2 className="section-title">信任边界</h2>
      <Banner tone="warning">
        实例隔离是逻辑/进程/数据隔离，不是恶意 mod 的 OS 级沙箱：第三方 JAR 与应用同用户权限运行，仍可能访问其它文件。需要更强隔离时应另行配置低权限用户/容器/VM 并承担相应开销。
      </Banner>

      <h2 className="section-title">后端信息</h2>
      <dl className="facts-grid">
        <div className="fact">
          <dt>版本</dt>
          <dd>{meta?.version ?? "—"}</dd>
        </div>
        <div className="fact">
          <dt>Node</dt>
          <dd>{meta?.node ?? "—"}</dd>
        </div>
        <div className="fact">
          <dt>SQLite</dt>
          <dd>{meta?.sqlite ?? "—"}</dd>
        </div>
        <div className="fact">
          <dt>数据目录</dt>
          <dd className="mono">{meta?.dataDir ?? "—"}</dd>
        </div>
        <div className="fact">
          <dt>事件环缓冲</dt>
          <dd>{meta ? `${meta.events.bufferSize} 条` : "—"}</dd>
        </div>
      </dl>
      <p className="page__footnote">
        未实现能力以 /api/v1/meta.capabilities 为准；本界面不为未实现功能显示假的已支持状态。
      </p>
    </section>
  );
}
