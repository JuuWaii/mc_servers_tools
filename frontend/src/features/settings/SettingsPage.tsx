import type { InstanceSummary, Meta } from "../../api/types";
import type { ApiClient } from "../../api/client";
import type { ThemeChoice } from "../../app/theme";
import { Button } from "../../components/primitives";
import { IconMonitor, IconMoon, IconSun } from "../../components/icons";
import { AiSettingsPanel } from "./AiSettingsPanel";
import { WatchSettings } from "../watch/WatchSettings";
import "./settings.css";

const sections = [
  { id: "appearance-title", label: "外观" },
  { id: "ai-settings-title", label: "AI 翻译" },
  { id: "connection-title", label: "连接与认证" },
] as const;

const themes = [
  { value: "system", label: "跟随系统", icon: IconMonitor },
  { value: "light", label: "亮色", icon: IconSun },
  { value: "dark", label: "暗色", icon: IconMoon },
] as const;

export function SettingsPage({ api, meta, instances, themeChoice, onThemeChange, auth, onAiSettingsChanged }: {
  api: ApiClient;
  meta: Meta | null;
  instances: InstanceSummary[];
  themeChoice: ThemeChoice;
  onThemeChange: (choice: ThemeChoice) => void;
  auth: { hasToken: boolean; onOpenToken: () => void; onClearToken: () => void };
  onAiSettingsChanged: () => void;
}) {
  return (
    <section className="page settings-page" aria-labelledby="settings-title">
      <header className="page__header settings-header">
        <h1 id="settings-title" className="page__title">设置</h1>
        <nav className="settings-nav" aria-label="设置分区">
          {sections.map(({ id, label }) => <Button key={id} variant="ghost"
            onClick={() => document.getElementById(id)?.focus()}>{label}</Button>)}
        </nav>
      </header>

      <section className="settings-panel" aria-labelledby="appearance-title">
        <div className="settings-row">
          <div>
            <h2 className="section-title" id="appearance-title" tabIndex={-1}>外观</h2>
            <p className="section-hint">选择此设备上的控制台主题。</p>
          </div>
          <div className="segmented settings-theme" role="radiogroup" aria-label="主题">
            {themes.map(({ value, label, icon: Icon }) => <label key={value}
              className={themeChoice === value ? "segmented__item segmented__item--active" : "segmented__item"}>
              <input className="sr-only" type="radio" name="settings-theme" value={value} checked={themeChoice === value}
                onChange={() => onThemeChange(value)} />
              <Icon size={14} /> {label}
            </label>)}
          </div>
        </div>
      </section>

      <AiSettingsPanel api={api} onChanged={onAiSettingsChanged} />

      <section className="settings-panel" aria-labelledby="connection-title">
        <h2 className="section-title" id="connection-title" tabIndex={-1}>连接与认证</h2>
        <div className="settings-row">
          <div className="settings-session">
            <strong>{auth.hasToken ? "会话令牌已载入" : "使用当前连接的身份"}</strong>
            <p className="section-hint">浏览器可使用配对码或会话令牌。远程配对需要管理员启用 HTTPS。</p>
          </div>
          <div className="settings-actions">
            <Button onClick={auth.onOpenToken}>输入 / 更换会话令牌</Button>
            {auth.hasToken ? <Button variant="ghost" onClick={auth.onClearToken}>清除内存中的令牌</Button> : null}
          </div>
        </div>
        {meta?.canManageWatch === true && <WatchSettings api={api} instances={instances} />}
        <details className="settings-details">
          <summary>连接详情</summary>
          <dl className="settings-definition">
            <div><dt>当前地址</dt><dd className="mono">{window.location.origin}</dd></div>
            <div><dt>服务版本</dt><dd>{meta?.version ?? "—"}</dd></div>
            <div><dt>运行环境</dt><dd>Node {meta?.node ?? "—"} · SQLite {meta?.sqlite ?? "—"}</dd></div>
            {meta?.dataDir ? <div><dt>数据目录</dt><dd className="mono">{meta.dataDir}</dd></div> : null}
          </dl>
        </details>
      </section>
      <details className="settings-details settings-usage">
        <summary>服务运行与第三方组件</summary>
        <p>关闭控制台后，正在运行的服务器会继续运行。请在实例页停止对应服务器。</p>
        <p>第三方组件继承运行服务器的用户权限。安装前请核对来源和发布者。</p>
      </details>
    </section>
  );
}
