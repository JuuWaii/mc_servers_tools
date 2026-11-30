# 变更 07 插件设置

在实例的已安装插件列表中打开插件设置。设置来自选中插件数据目录现存的 `config.yml`、`config.yaml` 或 `config.json`。管理器校验组件记录、JAR 字节及其 Bukkit 或 Paper 描述中的插件名。遇到同名目录归属冲突、符号链接、硬链接或制品变化时，接口会拒绝操作。插件首次启用前可能尚无文件。

表单把布尔值和已知枚举显示为下拉选项。数值通过文本编辑，保留大整数的精度。字段旁显示英文原键和可用的英文说明，中文译文作为覆盖层。敏感值隐藏，列表、复杂值和未改动的字段保留在文件中。对单个字段的保存只替换对应值的源码区间，文件其余字节保持原样。配置无法安全解析时会显示诊断。

## API

- `GET /api/v1/instances/{instanceId}/components/{componentId}/settings?file=config.yml` 需要实例访问和 `read`。省略 `file` 返回首个可用配置。`document` 中的 `etag` 绑定实例、组件制品和该文件的内容。`writable` 同时考虑权限和运行状态。
- `PATCH` 同一路径，需要实例访问、`operate`、停服和 `If-Match`。请求体为 `{ "changes": [{ "id": "[\"log-notify\"]", "value": false }] }`。实例操作锁覆盖全部写入，旧 ETag 返回 412。响应含新 `etag` 和 `restartRequired`。
- `GET/POST .../settings/translation?file=config.yml` 读取翻译状态或操作本会话的翻译同意。通用插件只采用与当前字段路径及类型匹配的制品内同名默认配置键。LuckPerms 5.5.53 另有绑定精确制品校验和的发布者说明摘要。实例配置值、注释和文件内容不进入翻译请求。


### DeepSeek Flash 低推理

空白配置在「设置 → AI」默认选中 DeepSeek Flash 低推理，初始关闭。填写并保存设置后可启用。此预设固定使用官方地址 `https://api.deepseek.com`、模型 `deepseek-flash` 和 `reasoning_effort: "low"`。现有启动环境与已保存的其他提供方继续沿用。保存只写本机设置，显式确认后才测试连接。首次向此服务翻译插件字段前，仍需在插件设置确认发送范围。缓存从本机读取，服务不可用时可继续查看原文。

本机管理员可用 `GET /api/v1/ai/settings` 读取 ETag，再以 `If-Match` 和 `PUT` 保存 `provider: "deepseek-flash-low"`。预设只需选择启用状态和密钥操作。插件翻译使用上方接口，`enable` 必须发送 `confirmOutbound: true`，后续 `translate` 与 `enable` 都须提交当前 `providerScope` 和配置 `If-Match`。请求使用 DeepSeek JSON 输出，只有通过现有校验的译文可以进入缓存。 [DeepSeek Chat Completions](https://api-docs.deepseek.com/api/create-chat-completion/)

## 隔离验收

`backend/tests/plugin-settings.test.js` 用普通 HTTP 路由覆盖 YAML 与 JSON。标准运行使用合成配置和临时 HTTP 端口。通过 `MC001_AUTHORIZE_ISOLATED_PLUGIN_RUN=1`、`MC001_PLUGIN_TEST_CACHE` 和 `MC001_PLUGIN_TEST_MOJANG_RELATIVE` 可选启用真实运行用例，使用 R88/R89、R30 和 R52 的已校验私有缓存。

真实运行使用 Purpur 1.21.4-2416、Temurin Java 21 和 LuckPerms Bukkit 5.5.53。LuckPerms 通过正常组件安装和实例启动生成 37,469 字节的 `config.yml`。运行时保存返回 409。优雅停服后确认子进程退出和回环端口释放，普通 API 写入布尔、枚举和数值字段。除这三个值外，文件字节一致。关闭后清理测试实例。相关合成测试另覆盖不同插件的数据隔离、任意路径、符号链接、硬链接、权限、制品变化和旧 ETag。
