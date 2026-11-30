# MC-001 DSH 侧栏 bundle

状态：已通过正式 `plugin_manager install_bundle` 链接进 profile（`@mc/dsh-panel@0.1.0`）；`enabled` 可能已保存但未挂载，`application=failed`，真实原因是 linked-local bundle 无法解析 `@deepseek-ai/*` 裸导入（非 HMR 卡死）。Host 半已改为只用 Node 内建+本地文件、通过公开 `ctx.tools.register` 构造 ToolDefinition 与普通字符串凭据键，不再导出 Config schema（linked 约束）。第二次 hot retry 又暴露 exact Fetch route 规则：connection 路由必须写成 `/api/mc-tools/...`（`API_PATH='/api'`，见 dsh-client-connection `assertFetchRoute/endpointFromPath`）；已修复 Host 5 条路由，client 本就使用 `/api/mc-tools`。当前已 applied（Lead live：warnings[]、无需重启）；Host 5 工具与 sidebar `mc-tools` 已生效。Config schema 缺失属 linked 约束预期。

## Start 安全边界

- DSH 面板 **Start 禁用**：启动需在本机 Web 控制台按实例完成 JAR 信任与 EULA 同意；Client 不发送 `trustJar`、不代签 EULA、不调用 start。
- 本机控制台入口仅 loopback `http://127.0.0.1:31000/app`（新窗口 noopener）。
- Stop 仍可用；operate 需后端 `operate` scope token。
- 凭据：使用项目 daemon 的专用 read-only token（本机控制台签发），经 DSH 设置/凭据 UI 写入 `mc-tools/backend-token`；不复用账户 token、不把 admin token 放进 profile。
- UX：meta 失败/无 token 时仍显示通用本机控制台链接（默认 loopback 31000）；Stop 仅在 running 可用，操作失败保留列表并显示错误码；不按硬编码版本推断 dev/candidate；core 字段兼容 string/object。
- 面板从本机控制台引导启动。Agent 工具要求用户核对当前核心收据与 JAR，在本机记录 EULA 同意，并分别提供 `coreReceiptId` 与 `trustJar:true`。

热重试路径与回退见 `docs/DSH_ACTIVATION_RECOVERY.md`。

同仓库独立 bundle：DSH 左侧入口 + 管理面板 + 受权限 agent 工具，连接本机（或明确配置的 loopback）MC 后端。它是同一受认证后端的额外客户端，不重复实现服务端逻辑；没有 DSH 时独立软件仍可使用。

## 内容

- `index.js` 提供实例列表、启停与保存、日志和备份工具。保存等待游戏确认落盘。日志读取支持最近 1–200 条。动作与日志要求显式 `instanceId`，后端根据实例授权及角色校验。凭据存放在 `mc-tools/backend-token` 的 DSH 凭据记录。
- `client.js`：Client 半。注册 `sidebar.panellist`（id `mc-tools`）与 `main` keyed 面板；同源 `fetch('/api/mc-tools/...')`（Cookie 认证，无 URL token）。
- `translator-provider.js`：DSH 正式 `ctx.translator` 的 R7 纯文本传输 provider（外层负责 token 掩码/脱敏/预算；paid 路由需明确同意 + session；不使用 `cotTranslation`）。
- `locale/en.json`、`locale/zh.json`：双语元信息；`icon.svg` 原创图标；`docs/DETAIL*.md` 各含一张原创 `preview*.svg`。

## 安装/激活状态与恢复

- 已安装但未激活：不要重复 `install_bundle`（会 already-installed），不要手改 profile。
- 恢复：用户完全退出并重开 DSH → 正式 Plugin Manager 执行 `set_bundle @mc/dsh-panel enabled=true`（官方开关即可）。
- 回退：无 DSH 面板时继续使用独立 Web 控制台（`http://127.0.0.1:31000/app`）；DSH 内不显示入口/工具，不声称已支持。

## 安装（仅 Lead 审查通过后）

由 Lead 通过正式 `plugin_manager` 的 `install_bundle` 执行（绝对目录），不需要手写 profile。安装后按返回的 `application/warnings` 与真实面板验收；卸载用 `remove_bundle` 并检查 slot/路由/工具/凭据记录清理。

## 已知限制（未验证项）

- exact Fetch 路由的实际挂载前缀与 peer 403 行为、本地目录 bundle 对 `@deepseek-ai/dsh-tools` / `@deepseek-ai/dsh-credentials` 的 bare import 解析：安装后验证。
- Client Slots 实时 Inspect 当前不可用（无已连接页面），面板 slot 契约来自当前安装包源码；安装后需 `Slots.listSubTree` + 键盘路径验收。
- 未连接真实后端（runtime task-1 的 API 尚在实现）；未做真实 DSH `translator` 调用（paid 需用户同意）。

## 安全边界

- 只接受 loopback `backendURL`（`http://127.0.0.1:<port>`）；远端后端需后续显式设计与 TLS/配对，不在本版默认承诺。
- 不代理任意 shell；不读账户 token；面板不持有后端 token。
- 逻辑/进程/数据隔离不等于恶意 JAR 的 OS 级沙箱；Java 绑定只影响下次启动。
