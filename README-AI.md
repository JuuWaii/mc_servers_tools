# MC-001 开发与 AI 协作指南

此文档供在本仓库内定位代码、修改功能和验证改动的开发工具使用。用户操作步骤见[中文使用说明](README.md)。

## 入口与数据流

| 要修改的行为 | 从这里开始 | 验证入口 |
| --- | --- | --- |
| 本机窗口、菜单、应用启动与重连 | [Swift 桌面入口](desktop/shell/MC001Shell.swift)、[本机控制通道](backend/server/desktop-control.js) | [桌面构建与冒烟测试](desktop/shell/build_and_smoke.sh) |
| 页面、路由、请求与错误反馈 | [应用入口](frontend/src/app/App.tsx)、[功能页面](frontend/src/features)、[API 客户端](frontend/src/api) | 前端 Vitest 与生产构建 |
| HTTP、授权、数据库、实例进程 | [HTTP 应用](backend/server/app.js)、[会话](backend/auth)、[数据库](backend/db)、[实例运行时](backend/runtime) | [后端测试](backend/tests)与 [HTTP API](docs/API.md) |
| 下载、导入、已安装组件、世界备份 | [下载来源](backend/sources)、[导入](backend/imports)、[组件](backend/components)、[存档](backend/storage) | [来源测试](tests/sources)、[存储测试](tests/storage) |
| 插件字段翻译、服务设置与缓存 | [翻译服务](backend/ai)、[插件设置说明](docs/PLUGIN_SETTINGS.md) | [AI 测试](tests/ai)及对应后端与前端用例 |

修改持久化数据时先核对迁移及旧实例的读取路径。修改游戏端口时同时考虑数据库分配、属性文件和进程的实际监听。[端口更新协议](docs/INSTANCE_PORT_CHANGE.md)

## 安装依赖与运行面板

在仓库根目录执行。使用 Node.js 22.23.4、npm 10.9.9。桌面构建还需要 macOS、Xcode Command Line Tools 及带 LICENSE 的官方 Node.js 发行目录。

```sh
npm ci --prefix backend
npm ci --prefix frontend
npm run build --prefix frontend
```

下面的命令创建临时数据目录，后端在前台运行。按 Ctrl-C 停止。调试时从该目录的 `daemon.json` 读取监听端口，访问 `http://127.0.0.1:<端口>/app/`。本机认证使用同一目录的 `runtime/session-token`。避免将该令牌、AI 密钥或世界数据写入提交或测试日志。

```sh
test_data="$(mktemp -d)"
echo "$test_data"
MC001_DATA_DIR="$test_data" MC001_PORT=0 npm start --prefix backend
```

## 选择验证范围

```sh
npm test --prefix frontend
npm run build --prefix frontend
sh tests/run-portable.sh
```

便携套件包含 Node 和 Python 用例。需要特定 JDK 或真实游戏工件的场景单独运行。完整后端套件使用 `npm test --prefix backend`。在 macOS 上，将 Temurin 17、21 分别解压到 `.local/managed-jdks/temurin-17` 和 `.local/managed-jdks/temurin-21`，每处包含 `Contents/Home/bin/java`。将官方 arm64 的 17.0.21+9 和 21.0.13+9 原始归档放入 `.local/managed-jdks/downloads/`。精确文件名与摘要见[安装器测试](backend/tests/installer.test.js)。

[隔离验收](tests/acceptance)含真实服务端和桌面包相关用例。停服导入和核心准备可使用经校验的 Vanilla 1.20.4 和 Paper 1.20.4 build 499。真实开服须在隔离实例上确认 EULA。报告验证结果时说明所测提交、架构、失败或跳过的用例。

## 打包与许可

[GitHub Actions 工作流](.github/workflows/macos-installers.yml) 在推送到 main 或手动运行时调用[安装镜像脚本](desktop/shell/build_dmg.sh)。每个架构的产物包含 DMG 和 `SHA256SUMS`。

在独立检出中构建。先安装依赖并完成前端生产构建，再用与[版本清单](desktop/shell/node-versions.json)一致的官方 arm64 Node 运行：

```sh
canonical_file="$(mktemp)"
git ls-files -z -- backend | LC_ALL=C sort -z | xargs -0 shasum -a 256 > "$canonical_file"
MC001_RELEASE=1 MC001_CANONICAL_FILE="$canonical_file" bash desktop/shell/build_and_smoke.sh
rm -f "$canonical_file"
```

arm64 应用输出为 `desktop/shell/.build/MC-001.app`。将 `MC001_PACKAGE_APP` 指向待验应用，可运行 `node --test tests/acceptance/round74-packaged-process-gate.test.mjs` 验证包内启动。应用随附 Node、运行依赖许可证和 NOTICE；浏览器端的许可汇编路径为 `/app/LICENSES.txt`。本项目源码尚未指定授权条款。

## 实例首启与运行状态

概览与启动弹窗通过 `useStartupCheck` 共享当前实例的 `startup-eligibility`。检查仅表示前置条件，提交前必须再次读取并比对核心凭证和指纹。启动时后端再次核验文件与 EULA。端口配置检查涵盖 1–65535，自动分配仍使用高端口。实例操作、删除和本机会话分别读取 `meta.canOperateInstances`、`canDeleteInstance` 和 `localSession`。地址复制还要求页面来自回环主机且 `port-status` 证明本实例拥有该监听端口。旧后端没有这些证据时不展示可复制地址。

执行 `npm --prefix frontend test` 和 `node --test backend/tests/startup-eligibility.test.js`。在具备测试授权的环境下，[克隆双服脚本](docs/INSTANCE_CLONE.md)还覆盖空实例引导、端口冲突后的修复跳转、显式核心确认、浏览器启停及连接地址。脚本拦截剪贴板写入核对内容，避免覆盖系统剪贴板。Java 登记和核心凭证使用隔离夹具，未通过脚本下载游戏。
