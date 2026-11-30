# MC-001

MC-001 是面向 Minecraft Java 版服务器的中文管理工具。macOS 桌面应用和浏览器使用同一后端，可管理多个实例、Java 运行时、服务端核心、组件、控制台和存档。实例首次启动需要用户确认 Minecraft EULA 和核心来源。

## 从源码构建

使用 Node.js 22.23.4、npm 10.9.9。构建桌面应用另需 macOS 和 Xcode Command Line Tools。两个 lockfile 固定了安装依赖。

```sh
npm ci --prefix backend
npm ci --prefix frontend
npm run build --prefix frontend
```

可在本机临时数据目录启动浏览器面板。第二条命令会占用该终端，按 Ctrl-C 停止。后端默认仅监听本机，从 `daemon.json` 读取端口，用 `runtime/session-token` 的内容在浏览器完成本机认证。请在结束后移除测试数据目录。

```sh
test_data="$(mktemp -d)"
MC001_DATA_DIR="$test_data" MC001_PORT=0 npm start --prefix backend
```

访问 `http://127.0.0.1:<端口>/app/`。公网或局域网使用需另行配置受信任的 HTTPS 监听和配对策略。第三方核心与组件以当前 macOS 用户权限运行。

## 验证

```sh
npm test --prefix frontend
sh tests/run-portable.sh
```

后端的 Java 进程、安装和迁移用例使用本机测试 JDK。将 Temurin 17、21 的 macOS JDK 解压目录分别放到 `.local/managed-jdks/temurin-17` 和 `.local/managed-jdks/temurin-21`，每个目录包含 `Contents/Home/bin/java`。将官方的 arm64 `17.0.21+9`、`21.0.13+9` JDK 原始归档放到 `.local/managed-jdks/downloads/`。归档文件名和 SHA-256 由 [installer 测试](backend/tests/installer.test.js)固定。

```sh
npm test --prefix backend
```

附加验收位于 `tests/acceptance/`。其中停服导入和核心迁移准备可使用来源校验一致的 Vanilla 1.20.4、Paper 1.20.4 build 499 工件，路径由相应用例指定。构建本地桌面包后，可令 `MC001_PACKAGE_APP` 指向该应用，再运行 `node --test tests/acceptance/round74-packaged-process-gate.test.mjs` 验证包内启动门禁。浏览器验收脚本单独运行，真实游戏用例要求为隔离测试实例确认 EULA。

## 桌面应用与第三方许可

使用从 Node.js 官方归档解压的 arm64 运行时执行下列命令。归档校验值在 [node-versions.json](desktop/shell/node-versions.json)。Smoke 测试使用临时目录和本机监听端口。

```sh
canonical_file="$(mktemp)"
git ls-files -z -- backend | LC_ALL=C sort -z | xargs -0 shasum -a 256 > "$canonical_file"
MC001_RELEASE=1 MC001_CANONICAL_FILE="$canonical_file" bash desktop/shell/build_and_smoke.sh
rm -f "$canonical_file"
```

输出位于 `desktop/shell/.build/MC-001.app`。应用包含 Node.js 官方许可、前端和后端依赖许可证及 NOTICE。界面可读的许可汇编也可从本机面板的 `/app/LICENSES.txt` 查看。MC-001 源码的授权条款尚未指定。Minecraft 服务端、第三方核心、模组、插件及 JDK 由用户从各自来源获取，适用各自条款。[Minecraft EULA](https://www.minecraft.net/en-us/eula)

## 技术参考

- [HTTP API](docs/API.md)
- [插件设置与汉化](docs/PLUGIN_SETTINGS.md)
- [修改实例端口](docs/INSTANCE_PORT_CHANGE.md)
