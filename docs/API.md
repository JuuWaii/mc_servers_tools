# 方屿 BlockIsle HTTP API 参考（v1）

- 版本前缀：`/api/v1`。破坏性变更升 `/api/v2`；响应头 `X-Api-Version: 1`。
- 传输：HTTPS（远端，经 TLS/反代）或 `http://127.0.0.1:<高位端口>`（本机默认）。默认只绑定 loopback。批量停止从 macOS 应用菜单发起。旧 HTTP 端点 `POST /api/v1/admin/shutdown` 向已认证客户端返回 `403 DESKTOP_CONTROL_REQUIRED`。
- 编码：UTF-8 JSON；时间戳为 Unix epoch 毫秒整数；ID 为 UUIDv7 字符串；布尔为 JSON true/false（库内存 0/1）。
- 请求追踪：每个响应带 `X-Request-Id`（客户端可传，服务端校验格式）；错误体同含 `requestId`。

## 1. 鉴权与权限

| 模式 | 场景 | 说明 |
| --- | --- | --- |
| 本机会话 token | 桌面壳/本机浏览器 | 守护进程启动生成短期 token（≥128 bit），仅存 `0600` 文件或经 stdin；请求头 `Authorization: Bearer <token>` |
| 远程配对 | 其他浏览器 | `POST /api/v1/auth/pair` 用一次性配对码换短期会话；配对码由管理员在本机生成/确认 |
| DSH 面板 | DSH 侧边栏 | 同一 token/会话机制，经用户明确配置的后端地址；不复用旧内部 API |

- 配对返回会话的授权信息和有效期。后续请求可用 `GET /api/v1/meta` 检查可用能力。
- 会话可组合以下权限。`read`（查看/订阅）、`operate`（启停/配置/存档/组件）、`admin`（用户、运行时安装、删除实例、远程监听）。
- 只读 token 不得用于写接口；控制台 stdin 需 `operate` 且写审计。
- Token/配对码**不得**出现在 URL、日志、错误体或 Git；服务端对 `Authorization`、密码、token 字段脱敏。
- **SSE 客户端必须用 `fetch` + `ReadableStream` 并在 `Authorization: Bearer` 头携带会话**；禁止 `EventSource` 把 token 放 URL/query（浏览器不会给 EventSource 加自定义头，这是硬规则，前端实现按此）。
- 浏览器端：`Origin` 校验 + CSRF token（cookie 模式时）/Bearer 模式；CORS 默认关闭；远程模式按白名单。
- 限流：按会话/IP 令牌桶；SSE/WS 连接数上限；429 带 `Retry-After`。
- 基线传输防护（M1 即实现）：Host/Origin 校验、请求体大小上限（默认 1 MiB，导入类另行流式限制）、请求头/URL 长度、并发连接、读写超时、慢客户端与 SSE 断开/背压；默认仅 `127.0.0.1`。
- 远程配对需要管理员显式配置 HTTPS 监听。可用能力由 `GET /api/v1/meta` 返回。

## 2. 统一错误模型

```json
{
  "error": {
    "code": "INSTANCE_PORT_CONFLICT",
    "message": "端口 25566 已被占用（实例 alpha）",
    "details": { "port": 25566, "occupiedBy": "instance:..." },
    "requestId": "req_01J..."
  }
}
```

- `message` 面向中文用户可展示；客户端**不得**解析 message 做逻辑，按 `code` 分支。
- 通用 code：`BAD_REQUEST`、`UNAUTHORIZED`、`FORBIDDEN`、`NOT_FOUND`、`CONFLICT`、`PRECONDITION_FAILED`、`RATE_LIMITED`、`INTERNAL`、`NOT_IMPLEMENTED`。
- 领域 code 前缀：`INSTANCE_*`、`JAVA_*`、`STORAGE_*`、`IMPORT_*`、`AUTH_*`、`OPERATION_*`。
- 校验错误附 `details.fields[]`；路径/沙箱错误 `PATH_ESCAPE`；EULA 未同意 `EULA_REQUIRED`。

### 官方目录读取错误

读取核心、备选构建、加载器、安装器、Java 发行信息或 Modrinth 官方组件目录时，保留接口原来的错误码与 HTTP 状态。能确定原因时，`error.details` 附带以下信息。

| 字段 | 取值 |
| --- | --- |
| `source` | `mojang`、`paper`、`folia`、`purpur`、`forge`、`neoforge`、`fabric`、`adoptium`、`modrinth` |
| `step` | `search`、`project`、`versions`、`version`、`builds`、`build`、`loaders`、`installers`、`releases`、`checksum` |
| `reason` | `timeout`、`dns`、`tls`、`network`、`policy`、`invalid`、`http` |
| `upstreamStatus` | 仅 `reason=http` 提供，值来自实际收到的上游响应。不要用本机的错误状态补值。 |
| `retryAfterMs` | 可选。上游 429 或 503 指定的等待时间，单位为毫秒。等待结束后允许用户手动重读。 |

Modrinth 使用 `search`（搜索结果）、`project`（项目资料）和 `versions`（版本清单）。选择指定版本时也要读取版本清单。前置组件计划正常返回但受阻时，已确认的来源信息位于 `plan.blockers[].details`。市场只查到部分结果时保留 `incomplete`，不要把部分成功显示为无匹配结果。自定义来源不能冒充内置来源。提示只用于重读目录和重新核对计划，不能作为自动提交安装的依据。

例如，接口返回 502，详情为 `{"source":"neoforge","step":"versions","reason":"dns"}`，说明请求停在解析域名这一步。客户端遇到旧版后台或未知字段组合时应沿用通用错误处理。即使能识别来源，也只能由用户手动发起[单源检查](DOWNLOADS.md#检查下载源)，且只能使用该接口明确支持的标识。

## 3. 通用约定

- 分页：`?limit=1..200&cursor=<opaque>`，响应 `{items:[], nextCursor:null}`；日志用递增 `seq` 游标。
- 异步操作：写接口返回 `202 { operation }`（长任务）或 `200 { instance }`（同步元数据写）。市场安装的 `Idempotency-Key` 规则见下文。
- 条件请求：配置/元数据带 `ETag`，写用 `If-Match`，冲突返回 `412 PRECONDITION_FAILED` + 当前版本摘要。
- 实例作用域：所有实例相关路径含 `{instanceId}`，服务端按会话授权 + 路径沙箱校验（realpath 必须在实例根内），不依赖 UI 当前选择。
- 不做通用系统 shell 端点。

## 4. 资源模型

### Instance

```json
{
  "id": "0199...",
  "name": "生存服",
  "state": "running",
  "stateReason": null,
  "mcVersion": "1.21.4",
  "core": { "type": "paper", "version": "1.21.4-232", "loader": null, "loaderVersion": null },
  "javaBinding": {
    "_comment": "下次启动将使用的绑定（不可变，仅显式切换时新建）；运行中实际绑定见 javaBindingRunning",
    "runtimeId": "0199...",
    "absPath": "/Users/.../runtimes/temurin-21/Contents/Home/bin/java",
    "vendor": "Eclipse Adoptium",
    "version": "21.0.5+11-LTS",
    "arch": "arm64",
    "source": "adoptium_api",
    "sha256": "…",
    "verified": true
  },
  "port": 25566,
  "players": { "online": 2, "max": 20 },
  "metrics": {
    "cpuPercent": 12.4,
    "rssBytes": 734003200,
    "diskBytes": 123456789,
    "tps": null, "mspt": null,
    "tpsReason": "no-source", "msptReason": "no-source"
  },
  "javaBindingRunning": null,
  "effectiveLaunchPlan": null,
  "isolation": { "rootDir": "/…/instances/<id>", "pid": 12345, "startedAtMs": 0, "trustBoundary": "same-user-process" },
  "createdAtMs": 0, "updatedAtMs": 0
}
```

- `state`: `stopped|starting|running|stopping|crashed|installing|restoring|unknown`。
- `javaBinding` 只表示**下一次启动**的解析绑定（含 absPath/vendor/version/arch/source/sha256/verified）；`javaBindingRunning` 表示**当前进程实际**绑定，停服时为 `null`；两者差异即“运行中版本固定、切换只影响下次启动”。`effectiveLaunchPlan` 摘要在实例运行时给出 `{resolvedAtMs, argvHash, cwd, envPolicy, tmpDir, crashDumpPath}`（敏感环境值不返回）。
- `GET /instances` 列表项返回同一 Instance 摘要（含 `metrics`、`javaBinding`/`javaBindingRunning`、`isolation`），前端概览无需逐行再请求详情；`players` 无真实来源时为 `null`。
- 指标无真实来源时**必须**为 `null` 且给 `*Reason`，前端显示“暂无数据”，不得以 0 冒充。
- `trustBoundary` 固定提示：逻辑/进程/数据隔离，非恶意 mod 的 OS 级沙箱。

### 异常退出线索

只有 `GET /api/v1/instances/{id}` 的 `instance` 对象可能含有 `exitDiagnosis`。调用方须拥有 `read` 和该实例的访问权限。实例须处于 `crashed`，且当前后台记录了这次异常退出。列表、写操作、访客看板、事件和审计均不增加该字段。

```json
{ "code": "heap", "exitedAtMs": 1723000005000, "seq": 418, "scanned": 73, "partial": false }
```

- `code` 可取 `port`、`heap`、`native-memory`、`java-version`、`mod-conflict`、`world-lock`、`eula`、`storage-full`、`permission`、`invalid-jar`、`fabric-download-timeout` 或 `unknown`。这些是本地日志线索，不能单凭退出码确认故障。没有可靠匹配时返回 `unknown` 和 `seq: null`。
- `exitedAtMs` 为后台记录退出的 Unix 毫秒时间。非空 `seq` 对应该实例日志中的匹配行，可能已从缓冲区淘汰。`scanned` 为检查行数，仅使用本次进程的内存日志尾部，最多 500 行、512 KiB。`partial: true` 表示仅检查了尾部，或输出可能不完整。诊断不含日志原文，不读取磁盘日志，不执行修复。
- 每个实例只保留最近一次，后台合计最多保留 128 个实例的记录。新进程开始、实例删除或后台重启后不再显示原记录。正常停服、主动强制结束、接管遗留状态、旧版后台或记录不可用时省略该字段，客户端应沿用原有状态提示。

### 延时正常停服与重启

`meta.capabilities.maintenanceCountdown === true` 表示后台支持这项功能。以下路径相对于 `/api/v1/instances/{id}`，均须有该实例的访问权限。POST 使用 JSON 对象，不接受额外字段或查询参数。

| 方法与路径 | 权限 | 请求与成功响应 |
| --- | --- | --- |
| `GET /maintenance-countdown` | read | 200，查询本实例计划和最近结果。 |
| `POST /maintenance-countdown` | read + operate | 201，提交 `{"action":"stop","delaySeconds":300,"expectedStartedAtMs":1797000000123,"confirm":true}`，或 `{"action":"restart","delaySeconds":300,"expectedStartedAtMs":1797000000123,"confirm":true,"trustJar":true,"coreReceiptId":"当前核心收据 UUID"}`。 |
| `POST /maintenance-countdown/cancel` | read + operate | 200，提交 `{"id":"当前计划 UUID","confirm":true}`，返回状态为 `cancelled` 的计划。 |

创建计划时，`expectedStartedAtMs` 必须是打开确认窗口时该实例详情中的 `isolation.startedAtMs` 正整数。示例时间只作格式示范。实例已换进程时返回 409，不能把旧确认自动重试到新进程。

成功响应为 `{nowMs,countdown}`。时间均为服务端 Unix 毫秒。没有计划时 `countdown` 为 `null`，否则含 `id`、`action`、`state`、`scheduledAtMs`、`dueAtMs`、`notice` 和可选的 `reason`。可用时长为 60、300、600、1800 秒。用 `dueAtMs - nowMs` 计算剩余时间，不能用客户端时钟判断后台是否已经执行。

- 每台正在运行的受管实例只允许一个计划。仅 `waiting` 可由有权操作该实例的用户取消。进入 `executing` 后包含预检和执行阶段，不能撤销。并发预约、过期 ID 或不可取消时返回 409，请刷新状态。手动停服或重启先进入停服阶段时，原计划失效。已执行的操作受现有实例锁约束。
- 预约时、剩余 5 分钟、1 分钟、10 秒及手动撤销时，通过游戏控制台发送固定通知。相同时间点只发一次。`notice: "sent"` 表示已提交给控制台，不保证每位玩家收到。`unavailable` 表示有通知未能提交或错过提醒时间，仍须查看计划状态。
- 计划仅存于当前后台内存，绑定创建者的会话和当时的进程。后台退出后不恢复。到期复核权限、实例锁、进程身份、维护状态及启动凭证。错过执行窗口不补跑。重启沿用启动预检、内存预留和正常停服，保存与正常退出均已确认才允许再次启动。停服后若授权失效或启动失败，实例可能保持停服。
- 终态 `succeeded`、`cancelled`、`failed` 最多保留 5 分钟，新的成功预约会替换旧结果。正常停服最多等待 60 秒，整个执行阶段限时 90 秒，超时不发送强制终止信号。失败后应核对实例当前状态，不能据此推断进程仍在运行或已退出。

| 失败时的 `reason` | 含义 |
| --- | --- |
| `process-changed` | 原进程已退出、正在停服、被替换或无法核实归属。 |
| `access-lost` | 创建者的会话过期、被撤销或不再具备相应权限。 |
| `busy` | 实例锁冲突，或备份、恢复、迁移等维护尚未完成。 |
| `launch-changed` | 核心收据、Java 绑定或启动条件已变化，需重新核对。 |
| `missed` | 超过预定时间 5 秒仍未开始正常停服，或系统时钟异常。 |
| `shutdown` | 后台正在退出，未继续计划。 |
| `memory` | 重启时内存预算不足。 |
| `timeout` | 等待正常退出超时，或重启超过执行时限。 |
| `save-unconfirmed` | 未能同时确认保存和正常退出。 |
| `action-failed` | 其他执行失败，请检查实例状态和启动条件。 |

#### 本机桌面菜单与轻量看板的私有只读操作

以下三个操作只在 macOS 私有 Unix 套接字上可用，均无 HTTP 路由。桌面端须核对后台进程和启动时的 nonce。单行 JSON 请求仅含 `action`、桌面控制密钥 `token` 和 `sessionToken`，不接收实例 ID、筛选或分页参数。后台每次核对当前静态本机管理员会话，要求不限实例且具备 read、operate 和 admin 权限。配对会话不可使用，后台关闭中拒绝请求。

| action | 成功响应 |
| --- | --- |
| `desktop.downloads` | 仅含 `ok`、`daemonPid`、`sampledAtMs` 和 `downloads` 汇总。 |
| `desktop.glance` | 返回 `ok`、`daemonPid`、`sampledAtMs`、未删除实例总数 `total`、最多 8 行的 `items`，可附加 `downloads` 和 `countdowns`。不含实例 ID。 |
| `desktop.navigation` | 复用同一次看板查询和采样，另在顶层返回 `instanceIds`。数组与 `items` 等长、同序，包含 0 至 8 个互不重复的规范小写 UUID。 |

仅用同一响应的 `instanceIds[i]` 定位 `items[i]`。行顺序可能变化，名称可能重复或已脱敏。ID 无效、重复或超出行数限制时整个导航请求返回 `{"ok":false,"reason":"DESKTOP_NAVIGATION_UNAVAILABLE"}`。旧后台不支持该动作或读取失败时禁用按行跳转。导航不会切换实例状态或赋予访问权限。访客看板和玩家分享不提供这些导航信息。

看板和导航响应的可选 `countdowns` 摘要遵循以下规则。

- 数组元素示例为 `{"index":0,"action":"restart","state":"waiting","remainingSeconds":58}`。每个 `index` 唯一，从 0 开始，仅指向同次响应 `items` 中的对应行（最多 8 行）。下次打开时行顺序可能变化，不能跨请求复用索引。
- `action` 为 `stop` 或 `restart`。等待中（`waiting`）按服务端 `sampledAtMs` 计算剩余秒数，向上取整并限制在 0 至 1800。执行中（`executing`）固定为 0，仍需等待操作结果。
- 仅投影当前计划。已结束、授权失效、进程归属无法核实或读取异常的条目省略。无可显示条目或旧后台不支持时省略整个字段。摘要不含计划或实例标识，读取不会执行、取消或清理计划，也不触发通知。

### 异常退出后进入停服维护

详情中的 `instance.repairRevision` 是一次性状态校验值（32 位小写十六进制），仅在当前后台有对应普通子进程的退出记录、详情时间仍匹配，且调用方可读、可操作该实例时提供。它不授予权限。不得从时间、PID、其他请求或历史日志推算。

`POST /api/v1/instances/{id}/actions` 需 `read`、`operate` 和实例访问权限。仅在用户确认后提交以下字段。

```json
{ "action": "prepare-repair", "confirm": true, "revision": "0123456789abcdef0123456789abcdef" }
```

- 成功返回 `200`，`result` 为 `{ "state": "stopped", "save": "unconfirmed" }`。重新读取详情可见 `stateReason: "repair-after-crash"`。此操作不写入正常停服凭据，不向任何进程发送命令，不更改组件或存档。
- 处理期间复核原会话、实例操作锁、退出记录、进程和恢复状态。记录过期、实例变化或冲突时刷新详情，根据最新状态决定下一步。不要自动重试。后台重启或记录失效后，旧值不能再用。

### Operation

```json
{ "id":"01912345-1234-7000-8000-000000000001", "kind":"runtime.library.install",
  "instanceId":null, "state":"running", "progress":{"phase":"download","done":12582912,"total":136452381,"bytes":12582912,"attempt":2},
  "error":null, "createdAtMs":1723000000000, "updatedAtMs":1723000005000, "cancellable":true }
```

### 访问控制与传输安全

- 实例级 ACL 中央校验：list 按 `session.instanceIds` 过滤；get/preflight/java-binding 对他实例返回 403 `INSTANCE_FORBIDDEN`；限定实例的会话只能在已获授权的范围内执行对应操作。只读会话不可写。
- `/api/v1/meta` 需要 `read`；
- 配置读写限于实例内的 `server.properties`、`config/**`、`plugins/**` 和 `mods/**`。`eula.txt` 返回 403，越界的 `level-name` 返回 400。读取按敏感键脱敏。保存使用响应正文中的 `etag` 作为 `If-Match`，缺失或过期均返回 412。成功后返回 `restartRequired: true`。
- 存档默认提供停服备份、校验和恢复。设置 `MC001_BACKUPS_ENABLED=0` 可关闭备份和快照计划，保存操作和保存计划仍可用。
- 存档启用时显式设置 `MC001_ALLOW_HOT_BACKUPS=1`，可为 macOS arm64 上经固定 Mojang 工件启动、绑定 Temurin 17.0.21+9 的 Vanilla 1.20.4 实例显式请求 `mode: "hot"`。全局 `GET /storage/capabilities` 返回 `storage.hotBackup`。单实例可用性由 `GET /storage/instances/{id}/capabilities` 的 `hotBackup` 布尔值给出。未启用时显式热备请求返回 501，启用后不符合条件的实例返回 409 `STORAGE_QUIESCE_UNSUPPORTED`。正常热备须经 `save-on` 回显才发布。
- 远程（显式 opt-in）：默认 `remote=false`，`/api/v1/auth/pair` 返回 501；`MC001_REMOTE=1` + `MC001_REMOTE_ORIGINS` 白名单启用一次性配对码（5min）→ 12h session（DB 仅存 hash）→ revoke；CORS preflight 仅白名单；TLS 由反代终止，daemon 不自行监听公网。

`GET /api/v1/meta` 的 `capabilities.core.managedLoaders` 列出当前管理器可受管安装的组合。每项只含 `source`、`gameVersion`、`build`、`javaMajor`。非 macOS 返回空数组。旧管理器可能缺少字段，执行前始终以计划为准。选择 `latest` 会解析为已核验的构建，安装记录须为具体版本。

[受管构建](MANAGED_LOADERS.md)包括 Minecraft 1.20.1 的 Forge 47.4.28（Java 17）、1.21.1 的 NeoForge 21.1.268（Java 21）和 26.3 的 Forge 66.1.8、NeoForge 26.3.0.109（Java 25）。先绑定对应 Java，使用 `POST /api/v1/instances/{id}/core/plan` 核对官方安装器。向同实例的 `POST .../core` 提交核对后的 `build`、`expectedSha1`、`installerTrusted:true`、`confirm:true` 及 `downloadOnly:false`。该操作只准备实例核心。备用流程提交 `downloadOnly:true` 以校验并暂存安装器。

`core.installer.install` 的 `download` 表示下载官方安装器，`verifying-installer` 表示核对安装器和 Java。随后按[指定版本的预取规则](MANAGED_LOADERS.md)准备 Mojang 原版服务端。已有文件会重新校验，缺少文件时进入 `downloading`。两个下载阶段的字节进度分别对应当前文件，不能相加或当作整项安装的完成率。`checking-libraries` 可出现在运行安装器前后，`installing` 表示官方安装器正在准备其余依赖，`publishing` 表示写入实例。这些阶段不提供完成百分比，请以任务终态确认结果。

安装器执行失败时只提供归类后的错误码与安全提示，无法判断原因时返回 `INSTALLER_EXECUTION_FAILED`。重新执行需要用户重新确认，查询任务不会触发执行。

受管发布使用 `POST /api/v1/instances/{id}/migrations/publish`。需要实例范围的 `read` 和 `operate` 权限。当前范围为 macOS arm64，源实例必须是已停止、已初始化主世界的 Vanilla 1.21.3–1.21.5，且已记录本地 EULA 同意。目标为同版本或更高版本的 Purpur 1.21.4 / 1.21.5。

```json
{"targetCore":"purpur","targetMcVersion":"1.21.4","build":"2416","trustJar":true}
```

可选的 `expectedMd5` 为页面核对的 32 位 Purpur 官方 MD5。服务端在下载前比较最新解析到的构建元数据。不匹配时操作返回 `MANAGED_MIGRATION_ARTIFACT_CHANGED`，此时需要重新核对构建并确认。省略该字段的命令行请求仍可使用。

`GET /api/v1/meta` 的 `capabilities.migrations.managedPublish` 提供 `available`、`targetCore`、`targetVersions` 和 `requiresExactBuild`。提交成功返回 `202 { "operation": { ... } }`，`operation.kind` 为 `migration.publish`。通过 `GET /api/v1/operations/{operation.id}` 查询实例范围内的进度。成功结果持久化 `result.instanceId`、`result.migrationId` 和 `result.receiptId`。启动时将新收据 ID 作为 `coreReceiptId`。操作在候选落盘前可以取消，进入候选准备后保留证据并完成或进入受管恢复。

暂停或中断时，使用 `GET /api/v1/instances/{id}/migrations/{migrationId}/publication-status` 查看 `managed.action`。若提示 `try-rollback-unstarted-candidate`，可以调用同迁移的 `POST .../rollback`。后端仅在试运行尚未绑定 Java、没有换位日志且源树匹配时执行撤销，并保留候选供核查。若提示 `preserve-for-recovery`，应保留候选、原目录和日志，等待核验后再尝试启动或发布。生产旧 `POST /instances/{id}/migrations` 和旧 confirm 返回 `409 MANAGED_GENERATION_PUBLICATION_REQUIRED`。

已完整发布且停服时，可以调用 `POST /api/v1/instances/{id}/migrations/{migrationId}/rollback-published`。请求需要实例的 `read`、`operate` 权限，以及显式确认和当前生效的新收据 ID。

```json
{"confirm":"rollback-published-generation","expectedReceiptId":"当前新收据的 UUID"}
```

返回 `202 { "operation": { ... } }`，操作种类为 `migration.rollback-published`。成功结果含 `instanceId`、`migrationId` 和恢复后的旧 `receiptId`。该收据可用于正式启动。回滚要求无进程、端口空闲，并核验发布日志、原 Java launcher 证明以及两棵树和配置。首次启动前按发布证据核验。启动后要求当前同一已就绪进程由管理器正常停服，且新树在停服后无可见变化。新树连同已保存的游戏进度移入独立保留位，旧树连同原配置回到实例根。已完成的回滚可用原确认重试，返回同一旧收据。崩溃、强制终止、缺失停服证据及未知换位仍需人工核验。

`publication-status.managed.postpublishRollback` 可为 `{state:"candidate",expectedReceiptId}`、`{state:"unavailable"}`、`{state:"complete"}` 或 `{state:"recovery_required"}`。`candidate` 表示元数据预检通过，实际回滚还会在同实例租约内复核磁盘状态。若操作返回 `ROLLBACK_PUBLISHED_RECOVERY_REQUIRED`，保留原位根、保留目录和记录，交由外部恢复核验。该状态会阻止正式启动和再次尝试回滚。


- SSE 每会话/全局连接上限默认为 2/32，超限返回 429 `SSE_CONNECTION_LIMIT`。全局事件流对慢连接使用最多 100 条的等待队列，溢出发送 `stream.dropped`。实例级过滤生效，限定实例的会话无法读取全局审计事件。
- 认证失败按 IP 限流（默认 20/min → 429 `AUTH_RATE_LIMITED`），**只对已提交但无效的凭据计数**；缺失 `Authorization` 仅为 401 不计数；任何成功认证立即清零该 IP 的失败窗口，避免未登录页面探针锁死合法会话。Host/Origin/体积/超时限制 + `nosniff`/`X-Frame-Options: DENY`/`Referrer-Policy`。
- `/app` 静态资源：realpath 边界、mime 白名单、CSP `default-src 'self'`、index no-cache、hash 资源 immutable；静态壳免 Bearer。会话建立入口及业务请求的区别见下文。

### Event（SSE）

`GET /api/v1/events?topics=instance,log,operation,storage,java`：`topics` 为逗号分隔的**事件前缀白名单**（如 `instance` 匹配 `instance.*`），缺省全部。仅吐会话有权实例的事件（实例级 ACL 由后端过滤）。

`GET /api/v1/events?topics=instance,log,operation,storage,java`，`text/event-stream`：

```
id: 1024
event: instance.state
data: {"seq":1024,"topic":"instance","instanceId":"…","state":"running","atMs":0}
```

- 一次后台运行中的全局事件编号 `seq` 从 1 递增。携带 `Last-Event-ID` 重连时，服务端只重放严格晚于该编号、符合订阅和访问权限的事件。全局事件的历史已被覆盖时，会先收到 `stream.reset`。
- 实例日志和全局事件响应都提供 `X-BlockIsle-Event-Epoch`。该随机标识随后台重启更换。新版客户端在重连时用同名请求头回传与上一次编号配对的标识。如果标识已变化，或者请求编号高于当前缓冲的最新编号，服务端先发送 `stream.reset`，再从本轮缓冲起点重放。旧客户端可省略标识，此时纯数字编号无法区分重启前后重叠的序号。
- `stream.reset` 的 `firstSeq` 和 `data.firstSeq` 都是缓冲中最早可重放的编号。该消息的 `id` 与 `seq` 为 `firstSeq - 1`，包括初始空缓冲的 `0`。收到重置后立刻断线也能从第一条继续。
- 事件类型：`instance.state`、`instance.metrics`、`log.line`、`operation.progress`、`storage.snapshot.progress`、`storage.restore.progress`、`runtime.install.progress`、`audit.entry`（admin）。
- 实例日志流使用 `GET /api/v1/instances/{id}/logs/stream?fromSeq=0`。`log.line` 的 `id` 和外层 `seq` 都是实例日志序号，日志行在载荷的 `data` 字段。重连优先使用 `Last-Event-ID`。慢客户端暂停写入，并在连接可写时从实例日志环重放。若部分日志已被环覆盖，先发送 `stream.dropped`，其中 `dropped` 为该连接跳过的行数。
- 环形缓冲大小可配置，`GET /api/v1/meta` 返回 `logBuffer{size,dropped}`，前端可见丢弃。
- 客户端断开仅取消订阅，不停止守护进程或服务器。

## 5. 端点

### 系统

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| GET | `/health` | 公开（loopback） | `{ok,version,uptimeMs,sqlite:"experimental"}`，不泄露敏感信息 |
| GET | `/api/v1/meta` | read | 版本、能力矩阵（已实现/未实现）、限制、缓冲配置 |
| GET | `/api/v1/audit` | admin | 审计分页查询 |

### 导入整合包时自动分配端口

在 `POST /api/v1/imports/inspect` 返回 `meta.autoPort: true` 时，可用 `POST /api/v1/imports` 提交 `{planId, confirm: true, name, port: null, autoPort: true}`。仅限拥有全局 admin 和 operate 的会话从收件箱里的 `.mrpack` 创建新实例。请勿同时传入实例 ID 或具体端口。确认后在提交阶段预留可绑定端口，将本机监听、正版验证和端口写入新实例，保留原包。旧客户端、服务器目录和未请求自动分配的导入仍使用原有流程。

### 实例

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| GET | `/api/v1/instances` | read | 分页；`?state=`；返回摘要 |
| POST | `/api/v1/instances` | operate | 创建元数据和目录骨架。请求含 `name`、`mcVersion`、`core` 等字段。省略 `port` 或传 `null` 由系统自动分配可绑定的回环端口。 |
| GET | `/api/v1/instances/{id}` | read + 实例 ACL | 完整对象，异常退出时可含 [本次退出线索](#异常退出线索) |
| POST | `/api/v1/instances/{id}/components/mac-audit` | 本机完整管理员 | 请求体 `{}`，按需[检查组件的 Mac 原生库](#组件的-mac-原生库) |
| POST | `/api/v1/instances/{id}/components/plugin-audit` | operate + 实例 ACL | 请求体 `{}`，按需[检查服务端插件](#服务端插件检查) |
| POST | `/api/v1/instances/{id}/components/forge-audit` | operate + 实例 ACL | 请求体 `{}`，按需[检查 Forge 与 NeoForge 模组](#forge-与-neoforge-模组检查) |
| POST | `/api/v1/instances/{id}/components/fabric-audit` | operate + 实例 ACL | 请求体 `{}`，按需[检查 Fabric 模组](#fabric-模组检查) |
| POST | `/api/v1/instances/{id}/components/check-updates` | read + operate + 实例 ACL | 用户主动[检查已安装组件更新](#检查已安装组件更新)，允许实例运行中检查 |
| POST | `/api/v1/sources/marketplace/pack-import` | 不限实例范围的 admin + operate | 校验已审查的官方 Modrinth 版本和 SHA-512，原子导入为新停服实例。按已验证清单保留 Minecraft 和加载器版本，并预配唯一回环端口。暂存阶段规范化 `server.properties` 的网络项，保留游戏设置，导入记录保存源配置与生效配置摘要。Java、核心、EULA 和启动分别确认。 |
| GET | `/api/v1/sources/marketplace/install-attempts/{key}` | 原提交会话的 operate + 当前目标授权 | 以安装尝试键查询同一任务。整合包还要求不限定实例范围的 admin。 |

#### 查询模组或插件版本

用 `GET /api/v1/sources/marketplace` 查询 Modrinth 时，传入 `kind=mod` 或 `kind=plugin`、`instanceId`、`q` 和 `verifyRelease=1`。后台使用该实例的具体加载器和游戏版本，复用兼容性检查取回的版本信息。

- `incomplete: true` 表示本页有项目尚未核对完成。空的 `results` 不能证明没有匹配项。保留已核对的结果，重试时复用当前请求及偏移量。下一页使用 `nextOffset`。
- 部分结果可含 `verificationIssue`，完全失败时读取 `error.details`。生成组件计划时，HTTP 200 也可能附带 `installable: false` 和 `blockers[].details`。三处都只使用已知的 `source`、`step`、`reason` 及可选的 `upstreamStatus` 和 `retryAfterMs`。例如本机接口的 502 与上游的 429 可以同时出现。
- 读到 Modrinth 限流提示时，本次搜索不再发起下一批核对。客户端保留最长有效等待时间，429 没有给出正等待时间时默认等待 60 秒。没有等待指示的 503 不会单独触发暂停。取消搜索会中止尚在执行的读取，等待结束不触发自动重试。
- 每个结果的 `compatibleVersions` 最多返回 32 项。每项含版本 ID `id`、作者版本号 `version`、发布渠道 `channel`、发布时间 `publishedAt`、字节数 `size` 和文件摘要 `sha512`。
- 正式版优先，同组按发布时间降序。首选版本的 ID 为 `compatibleVersionId`。若 `versionsTruncated` 为真，还有更靠后的版本。旧后台可能只提供首选 ID。
- 用户选择版本后，请将相应项目、种类和 `versionId` 传到组件计划接口。核对计划里的项目、版本、发布渠道、文件大小和摘要。修改选择后，丢弃此前的确认和晚到的响应。安装时仍须提交确切版本和 `expectedSha512`。

#### 安装新的前置项目

用户点「查看前置」后，从原组件计划的 `dependencies.missing` 选择一条 `type: "required"`、`installed: false` 且项目 ID 有效的记录。只对明确的 Modrinth 项目发起请求。需要 `operate` 权限和对应实例的访问权。

1. `POST /api/v1/instances/{id}/components/plan`，传 `{source:"modrinth", kind, projectIdOrSlug, newProjectOnly:true}`。仅支持 `mod` 或 `plugin`，项目 ID 必须是 8 位字母或数字。有固定版本要求时另传 `versionId`。未指定版本时按官方发布时间选取兼容的公开正式版。拒绝额外字段。
2. 检查 `plan.newProjectOnly === true`。未返回标记时请更新后台。检查项目、种类、版本、文件与 SHA-512。只有 `installable` 为真且用户单独确认后才可提交。
3. 停服后 `POST /api/v1/instances/{id}/components`，传上一步的项目、种类、来源和标记，补齐确切的 `versionId`、`expectedSha512` 和 `confirm:true`，同时发送本次提交独有的 `Idempotency-Key`。任务受理和文件校验沿用组件安装流程。在下载前和写入前核对项目记录，包括停用项和可识别的导入项。同项目已存在时拒绝替换。
4. 等待任务成功，再按原计划的项目及版本查询，复核 SHA-512。回到升级流程时仍需验证当前文件的 SHA-256。未确认的父项目、兄弟项目和可选依赖均不会自动安装。

#### 检查已安装组件更新

仅当 `GET /api/v1/meta` 返回 `capabilities.componentUpdates === true` 时显示检查入口。用户点击后提交 `{"componentIds":["modrinth:Ab123CdE"]}`，一次 1 到 16 个不同的已装组件 ID。打开页面、列出组件和后台轮询均不会触发检查。检查不会创建安装任务、执行 JAR 或更改实例。

先在本地核对受管插件或模组的安装记录、回退依据、文件大小和摘要。只对来源可核对的项目向 Modrinth 官方查询公开项目 ID、游戏版本和适用加载器。不会上传本地文件、文件名、路径、摘要、实例名或会话凭据。单个 JAR 按回退能力限制在 64 MiB 内。每个实例同时检查一批，后台最多两批，每批最多两项并行，限时 45 秒。超出并发限制返回 429，客户端断开会中止查询。

HTTP 200 的 `items` 按请求顺序返回，每项含 `componentId` 和 `status`。各项目可独立失败。

| 状态 | 含义 |
| --- | --- |
| `available` | 发现发布时间更晚、内容不同且通过兼容性预检的正式版。仅此状态附带 `currentSha256` 和 `candidate`。 |
| `current` | 已核实当前版本，未发现更新的适用正式版，或最新正式版与已装文件内容相同。 |
| `unverified` | 文件、回退记录、项目关联、发布时间或兼容性等证据不足。 |
| `unavailable` | 官方查询失败或项目暂不可用。可能含下述 `reason`。 |
| `unsupported` | 组件来源或当前核心不适用，例如本地 JAR 或自定义源。 |

仅 `unavailable` 可附带 `reason`。已识别的值包括 `timeout`（超时）、`network`（连接失败）、`rate-limit`（来源限流）、`unpublished`（项目未通过公开状态检查）和 `not-found`（来源未找到）。缺少明确依据时省略该字段。客户端对未知值采用通用提示，不展示原始错误。

补查沿用同一接口，由用户主动发起。界面将本轮尚未取得结果的项目，以及除 `unpublished`、`not-found` 以外的 `unavailable` 项目分成每批最多 4 项，依次提交。每批应答校验通过后才合并，保留其他项目。取消时丢弃未完成的应答，补查不会自动重复。服务端仍逐批核对权限和安装状态。

后台用已安装版本 ID 和实测摘要定位同一项目中的当前文件。按官方发布时间比较，版本名称不参与排序。仅考虑公开的 `release`，复核游戏版本、加载器、服务端适用性、实际选取的文件及依赖，Folia 需要明确的 Folia 支持。静态预检无法保证运行时兼容。

`candidate` 含 `projectId`、`versionId`（各 8 位 Modrinth ID）、`version`（显示文本）、`publishedAt`（ISO 时间）、`size`（字节）及 `sha512`。摘要均为小写十六进制。逐项升级按以下顺序进行。

1. 用 `POST /api/v1/instances/{id}/components/plan` 提交 `{source:"modrinth",projectIdOrSlug:projectId,kind,versionId}`，向用户展示安装计划。要求 `plan.installable` 且 `plan.project.id`、`plan.version.id`、`plan.file.sha512` 都与本次候选一致。
2. 用户明确确认并停服后，向 `POST /api/v1/instances/{id}/components/{componentId}/upgrade` 提交 `{versionId,expectedSha512,expectedCurrentSha256,confirm:true}`。两个摘要分别取自候选 `sha512` 和本次检查的 `currentSha256`。任一确认字段出现就必须提交完整四项，缺项返回 400。旧客户端仅用 `versionId` 选择版本和本地升级的接口继续可用。
3. 后台重新核对权限、本地文件和官方候选。依据变化返回 409，无法查询官方时返回 502。202 表示已受理，按返回的 `operation.id` 查询结果。同一组件已有确认升级在排队、暂停或执行时，再次提交返回 409 `COMPONENT_UPDATE_PENDING`，请查看原任务。下载沿用共享限速和校验，取得实例锁后复核停服状态、原文件、记录和依赖。发生冲突请重新检查。成功后保留原启用状态和逐项回退入口。全过程不会自动启停或补装依赖。

#### 组件的 Mac 原生库

仅在 `capabilities.macComponentAudit === true` 时提供入口。须持本机完整管理员静态凭据，配对会话不可用。在检查前后重新验证权限。请求不接受路径、查询参数和非空对象。插件服读取 `plugins`，模组服读取 `mods`。原版返回 409。结果不缓存。

`audit` 返回 `scanned`、`recognized`、`skipped`、`incomplete`、`totals`、`issuesTotal` 和 `issues`。`recognized` 计入可读取但没有 Mac 库的 JAR。`issuesTotal` 统计含 Mac 库或内容未查全的可读 JAR。`totals` 按 `intelOnly`、`armOnly`、`both` 和 `uncertain` 统计。列表最多 100 项，先列仅 Intel 的文件。每项含去掉扩展名的外层文件名 `name`（隐藏时为 `null`）、分组 `group`、文件计数 `intel`、`arm`、`universal`、`unknown` 和是否未查完 `partial`。不返回内部文件名、路径、元数据和原始异常。

复用组件检查的单工作线程和 8 秒上限。最多 512 个外层 JAR，总计 2 GiB，每个不超过 256 MiB。只读取一层内嵌 JAR 及 `.dylib`、`.jnilib`，单个选中条目解压后上限 16 MiB，累计 64 MiB。遇到限制、不可读内容或不能判定架构时，按不完整处理。只表示文件内的架构分布，不推断运行时一定加载的库。

#### 服务端插件检查

`GET /api/v1/meta` 的 `capabilities.pluginAudit === true` 表示后台支持此接口。只接受标准路径上的 POST 请求和空 JSON 对象 `{}`，拒绝指定文件、附加字段或查询参数。用户手动发起，客户端不自动重试。以下为在 Paper 测试实例中禁用一个前置插件后的 HTTP 200 响应。

```json
{
  "audit": {
    "scanned": 2, "recognized": 2, "skipped": 0,
    "incomplete": false, "issuesTotal": 1,
    "issues": [
      { "kind": "missing", "plugin": "ViaRewind", "dependency": "ViaBackwards" }
    ]
  }
}
```

- 仅支持 Paper、Purpur、Folia，检查 `plugins` 顶层非隐藏、以 `.jar` 结尾的文件。每个文件优先读根目录的 `paper-plugin.yml`，缺少时读 `plugin.yml`。不运行 JAR，不读取插件配置，不主动访问外网。已禁用的文件不计入扫描，手动放入的文件也能参与。
- 对应的声明包括 [Bukkit 插件依赖及别名](https://docs.papermc.io/paper/dev/plugin-yml/)、[Paper 的 bootstrap 和 server 依赖](https://docs.papermc.io/paper/dev/getting-started/paper-plugins/)及 [Folia 支持标记](https://docs.papermc.io/paper/dev/folia-support/)。不会把可选依赖当成必需前置。按加载阶段分开检查明确的必需加载顺序。
- `missing` 表示必需的前置未找到，`duplicate` 表示声明名称重复，`cycle` 表示参与加载顺序循环，`folia` 表示未声明支持 Folia，`uncertain` 表示无法核实。只有名称通过校验时才会提供 `plugin` 或 `dependency`。响应不含文件路径、插件代码或配置内容。
- 共享组件检查线程，同一时间只检查一个实例，最久 8 秒。最多遍历 4,096 个顶层目录项，检查 512 个候选文件，最多返回 100 项并用 `issuesTotal` 给出本次发现的总数。跳过文件、超出扫描范围或有不确定项时 `incomplete` 为真，没有报告问题也不能据此推断兼容。
- 运行中、停止或崩溃状态可检查。权限和实例访问范围在检查前后重新确认。目标不合适、实例繁忙或检查期间变化时返回 409，已有检查时返回 429，超时或无法完成时返回 503。检查不拦截启动。

#### Forge 与 NeoForge 模组检查

`capabilities.forgeAudit === true` 时，Forge 和 NeoForge 实例可用 `POST /api/v1/instances/{id}/components/forge-audit`。服务端按实例选择加载器，只接受空对象 `{}`，权限、时限和实例变化处理与[插件检查](#服务端插件检查)一致。后台不会自动安装文件或请求模组源。

```json
{
  "audit": {
    "scanned": 1, "recognized": 1, "skipped": 0, "declared": 1,
    "incomplete": true, "issuesTotal": 2,
    "issues": [
      { "kind": "missing", "modId": "waystones", "dependency": "balm", "required": "[21.0.59,)" },
      { "kind": "uncertain", "modId": "waystones", "dependency": "neoforge" }
    ]
  }
}
```

- 示例来自 NeoForge 1.21.1 的隔离实例。前三个计数按 JAR 文件统计，`declared` 统计识别的模组条目。只读对应加载器的顶层声明，必要时从清单读取版本。原始 TOML、配置和本地路径不会包含在检查结果中。
- 按 [Forge 的依赖字段](https://docs.minecraftforge.net/en/latest/gettingstarted/modfiles/)或 [NeoForge 的依赖类型](https://docs.neoforged.net/docs/1.21.4/gettingstarted/modfiles/)处理服务端相关要求。只在明确需要时报告 `missing`。其他类型包括 `duplicate`、`version`、`breaks`、`cycle`、`uncertain`。客户端专用或缺失的可选项不会报告为必需前置。
- `required` 和 `found` 为可选的范围及实际版本。只比较可确定的数字版本和受支持的 [Maven 版本范围](https://maven.apache.org/pom.html#dependency-version-requirement-specification)。加载器未知、预览后缀、嵌套供应者或未识别的文件可能使结论不完整。遇到 `incomplete` 应保留提示。检查最多返回 100 项，筛选与复制限于已返回的项目。

#### Fabric 模组检查

`GET /api/v1/meta` 的 `capabilities.fabricAudit === true` 表示后台支持此接口。在 Fabric 实例的组件页由用户主动发起，不接受文件名、路径、版本或查询参数。成功返回 HTTP 200，例如：

```json
{
  "audit": {
    "scanned": 4, "recognized": 4, "skipped": 0, "nested": 56,
    "incomplete": false, "issuesTotal": 2,
    "issues": [
      { "kind": "missing", "modId": "application", "dependency": "absent", "required": "*" },
      { "kind": "client-only", "modId": "client_mod" }
    ]
  }
}
```

- `scanned` 是检查的顶层 JAR 数，`recognized` 是识别到可用元数据的顶层数量，`skipped` 为其余无法检查的数量。`nested` 单独统计读到的内嵌模组。只查看实例 `mods` 目录直接包含的非隐藏、小写 `.jar` 文件。不会扫描子目录、停用文件或跟随链接。
- 按 [Fabric 元数据规范](https://wiki.fabricmc.net/documentation:fabric_mod_json) 和 [Loader 的发现逻辑](https://github.com/FabricMC/fabric-loader/blob/master/src/main/java/net/fabricmc/loader/impl/discovery/ModDiscoverer.java) 读取根部 `fabric.mod.json`（格式版本 1）及服务端可发现的父模组在 `jars` 中声明的内嵌库。检查顶层模组的 `depends`、`breaks`，考虑 `provides` 与客户端环境。内嵌模组只作为候选提供者，不把可选模块自身的 Java 要求套用给整个实例。版本取自实例、已安装核心凭证或配置的加载器版本、下次启动绑定的 Java。运行中检查也只反映当前文件和配置。
- `issuesTotal` 是发现项总数，`issues` 最多返回 100 项。每项含 `kind` 和 `modId`，按需提供 `dependency`、`required`、`found`。类型包括缺失依赖 `missing`、重复 ID `duplicate`、客户端专用 `client-only`、明确冲突 `breaks`、版本不符 `version` 和无法判定 `uncertain`。覆盖不足或存在无法判定项时 `incomplete` 为真。未覆盖完整文件集时，不能断言缺失或版本不符。静态检查不能保证兼容，不会阻止开服、执行 JAR、联网下载或更改文件。
- 每次最多遍历 4,096 个目录项，检查 512 份顶层 JAR（单份 256 MiB、合计 2 GiB）、1,024 份声明的内嵌库（深度 3、单份 16 MiB、合计 64 MiB）。ZIP 目录每份最多 50,000 项，合计 300,000 项。元数据每份最多 256 KiB，合计 8 MiB。超出扫描范围时应查看 `incomplete`。
- 后台同时只运行一次检查，重复请求返回 429。非 Fabric 实例、实例繁忙或文件集变化返回 409。无法安全检查或超过 8 秒返回 503。请求断开时取消检查。结果只用于本次响应，不持久化。

#### 市场安装恢复

`GET /api/v1/meta` 以 `capabilities.marketplaceInstallRecovery` 声明支持，且对有 `operate` 的会话返回顶层 `marketplaceRecoveryScope`。它是受域分隔的会话 ID 哈希，可用于区分同一浏览器的非凭据安装恢复记录。

市场客户端可为已确认的 `POST /api/v1/sources/marketplace/pack-import` 和 Modrinth 模组或插件 `POST /api/v1/instances/{id}/components` 发送 `Idempotency-Key`（16–128 位 ASCII 字母、数字、连字符或下划线，推荐随机 UUID）。组件请求须明确提交 `source: "modrinth"`、`kind`、精确项目 ID、精确 `versionId`、审查过的 `expectedSha512` 和 `confirm: true`。无键请求保持原接口行为。

服务端在异步元数据预检前，将尝试记录和任务行放在同一个持久事务中。有键 POST 返回 `202 { operation, retryable }`，重新提交同一键和 JSON 内容会得到同一任务。JSON 对象字段顺序不影响请求摘要。原会话用同一键提交不同目标、不同操作或不同内容返回 `409 MARKETPLACE_IDEMPOTENCY_CONFLICT`；未知键 GET 或其他会话重用已接受的键均返回 `404 MARKETPLACE_ATTEMPT_NOT_FOUND`。保留映射以供重启后查询，已接受的键不会按 24 小时回收。

有键 POST 和查询均返回 `retryable`。仅任务已失败或已取消、工作已经结束、并且未进入持久化提交屏障时为 `true`，表示可以重新审查后用新键显式提交。取消已登记但仍在清理时返回 `settling: true`，客户端继续用原键查询。超时或丢失 POST 响应时使用原键查询，或显式用原键和原请求重发。同一会话的相同请求仍在进行、清理或提交结果待核对时，改用新键返回 `409 MARKETPLACE_ATTEMPT_UNRESOLVED`。计划失效可能由任务报告 `MARKETPLACE_PLAN_STALE`。后端重启时尚未结束的尝试报告 `MARKETPLACE_INSTALL_INTERRUPTED`，`retryable` 仍按提交屏障判定。进入提交屏障后的失败须核对安装结果。

带市场键的任务也受原会话与当前目标授权约束。其他会话无法通过通用任务详情、取消接口、实例任务列表或单项详情发现这些任务。市场进度由任务查询接口提供。

| 任务与 `progress.phase` | 进度单位 |
|---|---|
| `import.commit` 的 `pack-download` | `bytes` 是整合包已下载字节，`total` 是整包字节数。 |
| `import.commit` 的 `download` | `done/total` 是已完成文件数和总文件数。`bytes` 只计当前文件，`fileTotalBytes` 为当前文件大小，未知时省略。 |
| `components.install` 的 `downloading` | `bytes`、`done` 均为当前组件已下载字节，`total` 为该组件字节数。 |

可选 `attempt` 从 1 开始，表示当前文件的连接次数。上游不接受续传时字节数可回落。总量缺失或为零时只展示已完成量。以任务终态核对结果，下载完毕仍需校验及提交。网络中断用 `ECONNRESET`、`NETWORK_ERROR` 等错误码表示，超时为 `TIMEOUT`，哈希或长度不一致为 `HASH_MISMATCH` 或 `SIZE_MISMATCH`。

### 实例管理与控制台

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| POST | `/api/v1/instances/{id}/clone` | 不限实例范围的 read + operate + admin | 停服后提交 `{name,port:null,copyWorld:false,attemptId}`，自动选端口，默认新世界。返回源实例的 `202 {operation}`。同一源和 UUID 重发须保持参数不变。受管 Forge 或 NeoForge 仅在 `capabilities.core.managedLoaderClone === true` 且已安装受支持构建并绑定对应 Java 时可克隆。省略 `copyWorld` 或传 `false`，传 `true` 返回 `409 CLONE_SOURCE_INVALID`。 |
| GET | `/api/v1/instances/{id}/clone?attemptId=…` | 同上 | 按请求 UUID 查询原任务。成功的 `operation.result.instanceId` 指向副本。[克隆范围与恢复](INSTANCE_CLONE.md) |
| GET | `/api/v1/instances/{id}/join-check` | 本机全局静态管理员 | 仅在 `capabilities.joinCheck` 为真时显示，按需[检查游戏状态](#本机游戏状态检查)。 |
| GET | `/api/v1/instances/{id}/port-status` | read + 实例 ACL | `configuredPort` 是实例配置，`listenPort` 是当前已核实归属的监听端口或 `null`。 `listener` 为 `owned`、`free`、`occupied-or-unavailable` 或 `unconfigured`。 |
| PATCH | `/api/v1/instances/{id}` | read + operate + 实例 ACL | 仅修改显示名称，正文 `{"name":"新名称"}`。将实例详情的 `nameEtag` 原样放入 `If-Match`，缺失或过期返回 412。改名时与其他未删除实例重名返回 409，按 NFC 归一化、去首尾空白并忽略大小写。返回更新后的 `{instance}`。端口另走服务器属性。 |
| DELETE | `/api/v1/instances/{id}` | admin | 默认仅删除已停实例，需 `?confirm=<name>`；数据默认保留并提示 |
| GET | `/api/v1/instances/{id}/startup-eligibility` | read + 实例 ACL | 启动候选预检；`notGuarantee:true`，返回 checks 和当前 receipt 摘要，无本机路径，不读 JAR 内容 |
| POST | `/api/v1/instances/{id}/actions` | operate | `start` 需要 `trustJar:true` 和当前 `coreReceiptId`。支持正常停服 `stop` 和单独的强制结束 `kill`，均限定授权实例。运行中的实例支持 `restart`，复用启动凭证，在同一实例锁内先确认保存和正常退出再启动。 `save` 与该实例的快照、恢复及自动保存串行，游戏确认后返回 `result.saved:true`。 |
| GET | `/api/v1/instances/{id}/logs` | read | `?limit=1…200` 返回最近日志。指定 `cursor` 时从该序号之后顺序返回，分页使用响应中最后一条记录的 `seq`。 |
| GET | `/api/v1/instances/{id}/logs/stream` | read | SSE 实时日志（Last-Event-ID） |
| POST | `/api/v1/instances/{id}/console` | operate | `{command}` 写 stdin，审计；返回 `{accepted:true}`，回显走日志流 |
| GET | `/api/v1/instances/{id}/players` | read | 当前受管进程的完整在线列表。返回 `players`、`online`、`max`、`sampledAtMs`、`reason` 和会话的 `canOperate`。停服、热备或无法识别控制台回复时，列表与人数为 `null`。 |
| POST | `/api/v1/instances/{id}/players` | operate | `{action,player,reason?}`。支持 `op`、`deop`、`ban`、`pardon`、`kick`。原因只适用于封禁和踢出。`accepted` 确认写入当前进程 stdin，结果由服务端日志回显。操作写入审计。 |
| GET | `/api/v1/instances/{id}/metrics` | read | 玩家数来自当前受管 JVM 的回环 Minecraft Status，每实例最多每 10 秒采集一次。未取得数据时返回空值和原因。TPS/MSPT 仍按数据来源分别报告。 |
| GET | `/api/v1/instances/{id}/memory` | read + 实例 ACL | 返回已保存模式、自动建议、当前预算与缺口估算、下次启动堆、当前进程启动堆和 RSS 采样。 |
| PUT | `/api/v1/instances/{id}/memory` | operate + 实例 ACL | 提交 `{mode:"auto"}` 或 `{mode:"manual",initialMiB,maxMiB}`，保存后在下次启动或正常重启时生效。 |
| POST | `/api/v1/memory/preview` | 全局 read + admin | 提交 `{"instanceIds":["…","…"]}`，按选择顺序预演各实例的启动内存，并提供独立的均衡分配参考。 |
| GET | `/api/v1/instances/{id}/files?path=` | read | 沙箱内的目录条目和 `editable` 标记。根目录的 `parent` 为 `null`，一级目录的 `parent` 为空字符串。 |
| GET | `/api/v1/instances/{id}/config?path=` 或 `/api/v1/instances/{id}/files/content?path=` | read | 返回相对路径、格式、脱敏文本、`etag`、`redactedKeys` 和 `errors`。 |
| PUT | `/api/v1/instances/{id}/config?path=` 或 `/api/v1/instances/{id}/files/content?path=` | operate | 请求正文为 `{content}`，带 `If-Match`。语法校验和敏感值还原通过后原子保存。 |
| GET | `/api/v1/instances/{id}/server-properties` | read | 返回实际文件属性行、中文词表、控件定义、托管设置和当前访问权限。秘密仅返回遮蔽标记，未生成的文件返回 `exists:false` 和条件初始化用 ETag。 |
| PATCH | `/api/v1/instances/{id}/server-properties` | operate | 带 `If-Match`。正文支持 `changes:[{line,key,value}]`、`additions:[{key,value}]`、`syncManaged`，或明确 `initialize:true`。`changes` 的 `value:null` 移除该非敏感、非托管行。 |

`meta.capabilities.instanceMemory` 声明实例内存设置能力。未设置的实例使用自动模式。手动堆接受 128–65536 MiB 的整数，初始堆须小于或等于最大堆。自动建议使用 Java 绑定、实例核心、宿主可用内存、系统预留和同一 daemon 内其他实例的启动及运行预算。每次启动重新计算可用预算并同时预留非堆内存。预算不足时返回 `409 INSTANCE_MEMORY_INSUFFICIENT`。正常重启会在停止现有进程前检查并占用预算，并在实际启动前再次检查宿主内存。RSS 是整进程的操作系统采样。升级前启动的进程可能没有启动堆记录，仍计入预算。

`GET` 和 `PUT /api/v1/instances/{id}/memory` 的响应在 `budget` 同级提供只读的 `capacity`。旧版响应可能省略该字段。未绑定 Java 或无法可靠估算时返回 `null`。数值均为以 MiB 计的非负安全整数。

| 字段 | 含义 |
| --- | --- |
| `minimumHeapMiB`、`preferredHeapMiB` | 当前核心和 Java 版本在自动模式下使用的最低堆与偏好堆。 |
| `baseNativeMiB` | 固定非堆预留。最大堆为 M 时，启动总需求为 `M + baseNativeMiB + ceil(M / 8)`。 |
| `minimumRequiredMiB` | 自动模式最低堆对应的启动总需求。 |
| `maxFittingHeapMiB` | 按当前预算可容纳的最大手动堆，精确到 1 MiB，上限 65536。连 128 MiB 堆也放不下时为 `null`。 |
| `requestedMiB` | 手动模式按已保存的最大堆计算总需求。自动模式按建议堆计算，无建议时取 `minimumRequiredMiB`。 |
| `shortfallMiB` | 当前缺口，等于 `max(0, requestedMiB - budget.budgetMiB)`。 |

例如，NeoForge 自动模式最低堆为 1536 MiB，启动总需求为 2240 MiB。若预算为 2239 MiB，缺口为 1 MiB，手动堆最多可设 1535 MiB。手动上限只反映预算，过小的堆可能无法运行整合包。运行中实例的估算会计入本实例已核实、停服后可回收的 RSS。释放内存后可重新读取预算，缺口为零也不保证稍后能启动。

**多服内存预演**

仅当 `meta.capabilities.memoryPreview === true` 时可用。会话须同时有 `read`、`admin`，且 `instanceIds === null`。请求使用 `application/json`，只接受 1 到 16 个不重复的小写实例 UUID，不接受查询参数、外部负载或自填预算。格式错误返回 400，超过 2 KiB 返回 413。未认证返回 401，权限不足返回 403。任一实例已删除或不存在时整批返回 `404 INSTANCE_NOT_FOUND`，请刷新列表后重新选择。

成功返回 200 和 `{sampledAtMs,budget,items,remainingMiB,balanced}`。后端只采样一次，`sampledAtMs` 为 Unix 毫秒，内存容量均以 MiB 计。预演只读，不启动进程、不预占内存、不改设置，也不检查协议、核心和端口等其他启动条件。

| 字段 | 含义 |
| --- | --- |
| `budget` | `budgetMiB` 是初始可用量，已考虑系统预留 `systemReserveMiB` 和现有进程、在途启动等承诺量 `otherCommittedMiB`。同一实例重启只计较大的一份。 |
| `items[]` | 按请求顺序返回 `instanceId`、已保存的 `mode`（`auto` 或 `manual`）、`status`、本项之前的 `budgetMiB` 和之后的 `remainingMiB`。 |
| `items[].status` | 只有 `fits` 扣减本项需求。`insufficient-memory` 保留预算供后续实例使用。`java-binding` 表示缺少绑定或需要重新绑定，`not-stopped` 表示状态或进程、启动锁、预留记录无法确认已停服。后两类跳过，以下六项均为 `null`。 |
| `initialMiB`、`maxMiB`、`nativeMiB` | 初始堆、最大堆、堆外预留。手动模式保留实际设置，自动模式按该步预算计算，自动档放不下时列出最低档。 |
| `requestedMiB`、`shortfallMiB`、`minimumRequiredMiB` | 本项总需求、按本项之前余额计算的缺口、自动模式最低总需求。 |
| 顶层 `remainingMiB` | 按当前设置依次扣减能放下的实例后的余额。各项缺口不可相加。 |

`balanced` 从初始预算独立计算，`count` 只统计可估算的实例，含手动和顺序预演中预算不足的实例。`minimumRequiredMiB` 为这些实例的自动最低总需求，`shortfallMiB` 为整体最低缺口。若缺口大于零或没有可估算实例，返回 `items: []` 和 `remainingMiB: null`。否则先满足各自最低档，再按选择顺序轮流将最大堆增加 64 MiB，同时计入相应的堆外增量，直至余额不足或各自达到推荐上限。`balanced.items[]` 包含 `instanceId`、`initialMiB`、`maxMiB`、`nativeMiB`、`requestedMiB`，`balanced.remainingMiB` 为该方案的余额。这些值仅供调整参考，实际启动仍使用已保存设置并重新采样。

例如两台使用自动模式的 Forge 和 NeoForge 各需至少 2240 MiB。初始可用 4479 MiB 时，第一台放得下，第二台差 1 MiB。顺序预演结余为 2239 MiB，均衡预览的整体最低缺口为 1 MiB，暂不列出分配建议。

`meta.capabilities.serverProperties` 声明可视化属性能力。行号和英文键与 ETag 一同确定更新目标，普通重复键按文件中的行分别显示，旧值无需重写。变更经服务器校验，支持保持注释、未修改行的原始转义和换行。端口同步使用当前实例已分配的端口，创建文件时按同一分配写入。

`online-mode` 由具有实例操作权限的会话选择，保存后在下次启动生效。新建和市场导入使用 `true`，普通文件导入保留源文件的显式值，旧文件缺少此键时沿用 Java 版默认值。编辑器显示重复定义中最后生效的一条，明确保存选择会消去该键的重复项。同步托管网络设置保留玩家账号验证选择。`false` 跳过服务端账号验证，可能导致玩家名被冒用或玩家 UUID 与原有资料、白名单、管理员权限不匹配。[PaperMC 玩家身份说明](https://docs.papermc.io/velocity/security/)

常用属性使用对应版本的控件，其余键使用文本输入。[PaperMC 属性参考](https://docs.papermc.io/paper/reference/server-properties/)

配置接口支持 UTF-8 的 `.properties`、`.json`、`.yml`、`.yaml` 和 `.toml`，文件上限为 1 MiB。内容无法安全解析时，读取返回 `raw: null` 和不含源文的 `errors`。YAML 锚点、别名、显式标签及复杂键无法安全脱敏，返回该诊断。保存时需要保留脱敏占位，含敏感字段的 YAML/TOML 数组需要原样保留。

`startup-eligibility` 中 `GENERATION_NOT_PENDING.ok=false` 表示未决、不可读、损坏或未能证明安全的整树迁移，`reasonCode` 是分类码而不是路径。`generation.classification` 取 `clear`、`pending_generation`、`completed_but_unproven`、`blocked_generation` 或 `unavailable`；`generation.gate` 只包含状态、原因、阶段和 DB 分类，不返回路径、nonce、迁移 ID 或 witness。该字段只描述整树日志，不是 JAR 候选试运行，也不授权启动、发布或自动恢复。旧版响应可能不含该项；客户端不以缺项取代实际 `start` 校验。若启动时才发现阻止，`start` 返回 `409 CONFLICT`，`details.code` 为 `GENERATION_START_BLOCKED` 或 `GENERATION_GATE_FAILED`；停止不会被此检查阻断。

#### 自定义来源

自定义来源使用 MC-001 JSON v1 清单。清单顶层包含 `schemaVersion: 1` 与 `entries`。清单上限 512 KiB、256 条，最多登记 32 个来源。每条清单记录需要下表中的通用字段，并按类型补充对应字段。

| 类别 | 必填字段与格式 |
| --- | --- |
| 通用 | `id`（来源与类别内稳定且唯一）、`kind`、`name`、`version`、精确 `gameVersion`、同主机 `url`、简单文件名 `fileName`、精确字节数 `size`、64 位十六进制 `sha256`。可选 `license`。 |
| `core` | `provider` 为 `paper` 或 `folia`，`build` 为精确的数字字符串。JAR 上限 256 MiB，SHA-256 必须匹配独立取得的官方构建记录。核心凭证保存官方来源，实例核心元数据另记下载镜像主机。 |
| `mod` | `loader` 为 `fabric`、`forge` 或 `neoforge`。JAR 上限 64 MiB，安装前检查实际类型、加载器和可识别的服务端环境。 |
| `plugin` | Bukkit 插件 JAR，上限 64 MiB。Folia 实例需要清单声明 `foliaCompatible: true`。 |
| `modpack` | `loader` 为 `fabric`、`forge`、`neoforge` 或 `vanilla`。Modrinth `.mrpack` 上限 256 MiB。压缩包清单中的依赖继续遵守既有官方 Modrinth 主机和哈希政策。 |

清单、文件和每次重定向使用登记的同一公开 HTTPS 主机，只允许标准 HTTPS 端口。拒绝地址中的凭据、查询参数和片段，逐跳核对 DNS 并固定连接地址。下载后核对实际大小与 SHA-256，核心与组件只写入目标停服实例，整合包只创建新的停服实例。安装阶段不运行脚本、安装器或 JVM，也不会同意 EULA。

| 方法 | 路径 | 权限与说明 |
| --- | --- | --- |
| GET | `/api/v1/sources/custom` | read。返回启用的来源和当前会话权限。不受实例范围限制的 admin + operate 可见完整清单地址和停用记录。 |
| POST | `/api/v1/sources/custom` | 不受实例范围限制的 admin + operate。提交 `{name,manifestUrl,kinds,trustConfirmed:true}`，验证后登记。 |
| PATCH、DELETE | `/api/v1/sources/custom/{sourceId}` | 与登记权限相同。PATCH 支持 `{enabled}` 或与登记相同的确认正文。DELETE 移除登记，保留已装资源及实例。 |
| GET | `/api/v1/sources/custom/{sourceId}/search` | read。选择 `kind`，可带 `q`。核心、模组和插件须带授权 `instanceId`，严格根据实际 Minecraft 版本、核心和加载器筛选。整合包省略 `instanceId`，可用 `gameVersion`、`loader` 筛选。 |
| POST | `/api/v1/sources/custom/{sourceId}/plan` | read，目标实例 ACL。提交 `{kind,entryId,instanceId?}`，返回文件事实、阻断/提示和用于确认的 `reviewId`。整合包必须省略实例 ID。 |
| POST | `/api/v1/sources/custom/{sourceId}/install` | operate 与目标实例 ACL。整合包另需不受实例范围限制的 admin，并传新实例 `name`。在预检正文上加 `reviewId`、`expectedSha256`、`confirm:true`、`trustConfirmed:true`。须提供 `Idempotency-Key`，同键恢复使用市场安装尝试查询。 |

已审查的来源、目标或资源有变化时，任务报告 `CUSTOM_SOURCE_REVIEW_STALE`。可按任务的 `retryable` 状态重新预检。

### Java 运行时

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| GET | `/api/v1/runtimes` | read | 返回运行时的完整 build、架构、来源、校验、所有权、引用计数和回收状态。`refCount` 含当前及历史绑定，`activeRefCount` 仅含当前绑定。`canManage` 表示当前会话是否有管理员权限。支持查看引用且具备全局读取和管理权限时附带 `canViewReferences: true`。本机静态管理员可使用批量更换时附带 `canRebindMany: true`。 |
| POST | `/api/v1/runtimes/rebind` | 本机静态全局 read + operate + admin | 预览和原子更换多个实例下次启动的 Java，见下文。 |
| GET | `/api/v1/runtimes/{id}/references` | 全局 read + admin | 仅按需读取，返回 `{runtimeId,items:[{instanceId,name,mcVersion,configured,running}],total}`。见下文。 |
| GET | `/api/v1/runtimes/library` | 不限实例范围的 admin | 列出可选 Java 主版本、macOS 架构、本机推荐架构及活动任务 ID。 |
| POST | `/api/v1/runtimes/library/plan` | 不限实例范围的 admin | 提交 `{major,architecture}`，核对 Adoptium 对应主版本的当前发行包，返回 `{plan}`，包含构建号、文件名、字节数和 SHA-256。 |
| POST | `/api/v1/runtimes/library` | 不限实例范围的 admin + operate | 提交 `{major,architecture,expectedSha256,confirm:true}`，返回 `202 {operation}`。校验并安装到 Java 全局库，实例绑定由用户另行选择。 |
| POST | `/api/v1/runtimes/install` | admin | 提交 `{archivePath,sha256,expectedMajor?,expectedArch?}`，返回 Operation。本机归档须位于配置的下载根，提交阶段前可取消。 |
| POST | `/api/v1/runtimes/import` | admin | 以 `{absPath,consentToProbeJava:true}` 探测并登记已知 JDK 根下的可执行文件。macOS 的 `/usr/bin/java` 会解析并登记当时选中的具体 JDK 路径。 |
| GET | `/api/v1/runtimes/{id}/delete-preflight` | admin | 返回 `allowed`、保护原因、引用计数及回收状态。路径和引用在写入时重新校验。 |
| DELETE | `/api/v1/runtimes/{id}` | admin | 将未被引用、未运行且未锁定的托管 Java 移入私有回收目录，保留原 runtime ID 和可恢复记录。受保护的运行时返回 `409 JAVA_RUNTIME_IN_USE`。 |
| POST | `/api/v1/runtimes/{id}/restore` | admin | 恢复可识别的回收目录、原 runtime ID 及原登记状态。目标路径占用或文件身份变化返回 409。 |
| GET | `/api/v1/instances/{id}/java-binding` | read | 当前绑定 + 可用运行时兼容矩阵 |
| PUT | `/api/v1/instances/{id}/java-binding` | operate | `{runtimeId,confirm}`；返回预检差异；仅影响下次启动 |
| GET | `/api/v1/instances/{id}/java-binding/provision` | read + 实例授权 | 返回所需 Java 主版本（由官方游戏元数据决定时为 `null`）、macOS 本机架构、实例版本和绑定的修订值，以及当前会话是否可以确认。 |
| POST | `/api/v1/instances/{id}/java-binding/provision` | admin + 实例授权 | 提交 `{confirm:true,revision}` 获得 `runtime.provision` Operation。发现、校验并安装官方 Temurin 后绑定本实例，或复用同一已验证归档。绑定在下次启动生效。 |

**Java 引用实例**　`configured` 表示当前未退役的绑定，`running` 表示后台登记的服务端进程引用了这份 Java，并不探测进程是否存活。二者都按登记 ID 或绑定路径匹配。每个未删除的实例只出现一次，按名称和实例 ID 排序，最多返回前 100 项。`total` 为截取前的实例总数。接口不接收查询参数或请求体，不返回路径、历史绑定和进程参数，也不决定能否回收。运行时 ID 中的加号可编码为 `%2B`。

**批量更换 Java**

向 `POST /api/v1/runtimes/rebind` 提交 JSON `{fromRuntimeId,toRuntimeId,instanceIds,confirm:false}` 预览。实例 ID 为 1 至 20 个不重复的值。只接受仍直接绑定来源的实例。目标须在另一安装位置，已登记、已验证、原生且与来源主版本一致。服务端需离线确认所有实例的游戏版本与加载器兼容性。

返回 `{applied:false,planHash,fromRuntimeId,toRuntimeId,items:[{instanceId,name,mcVersion,running}]}`。顺序跟随请求，`running` 表示该实例有登记中的游戏进程。此处与引用列表的 `running` 含义不同。确认时沿用原顺序和两个 ID，将 `confirm` 改为 `true`，加入本次 `planHash`。哈希随会话、后端重启、实例绑定或目标文件变化而失效，不得作为身份凭据。成功响应的 `applied` 为 `true`。

在同一数据库事务内重新检查并写入全部绑定与审计，提交后再发布事件。冲突返回 409 时需重新预览。收到不确定的网络结果时先读取现有绑定，禁止自动重发。不会启动 Java、切换当前游戏进程或回收旧安装。

`GET /api/v1/instances/{id}/java-binding/provision` 的 `activeOperationId` 可找回当前配置任务。Java 配置任务通过 `GET /api/v1/operations/{id}` 查询，提交前可用 `POST /api/v1/operations/{id}/cancel` 取消。取消需要 `admin`、`operate` 与该实例的访问权限。实例目标版本或当前绑定变动后需要重新预检。

### Fabric 原版服务端预下载

仅在 `meta.capabilities.fabricServerPrepare=true` 时提供。需要实例范围内的读取与操作权限，实例必须停服并具有可核验的官方 Fabric 启动器收据。两个请求均为 JSON，不接受查询参数、远程 URL 或路径。

| 方法 | 路径 | 请求与响应 |
| --- | --- | --- |
| POST | `/api/v1/instances/{id}/core/fabric-server/plan` | 发送 `{}`。200 返回 `{plan:{gameVersion,receiptId,sha1,size,ready,fingerprint}}`，仅联网检查 Mojang 元数据，大小按字节计。 |
| POST | `/api/v1/instances/{id}/core/fabric-server/prepare` | 发送 `{confirm:true,fingerprint}`。202 返回 `{operation,kind:"core.fabric.prepare"}`，通过原有任务和下载中心接口查询。 |

`ready=true` 表示原版包已存在且符合当前官方校验值，无需再提交。`fingerprint` 是绑定本次会话、实例、核心和文件状态的短期凭据，最多有效 10 分钟，提交成功排队后失效。断线后先查任务。完成以 `operation.state=succeeded` 为准。启动器依赖库、Java、EULA 和启服操作均独立处理。

Fabric 启动器下载原版服务端时连接超时，详情中的 `exitDiagnosis.code` 可能为 `fabric-download-timeout`。该线索不授予写入或启动权限。只有确认[进入停服维护](#异常退出后进入停服维护)后，才能在该状态下重试预下载。

停服维护下若留下可核实的同属主常规临时文件，计划会额外返回 `retainedTempBytes`，表示原样保留的字节数（可以为 0）。提交请求格式不变。计划、排队、下载与写入前均核对临时文件身份与元数据，不从它读取内容，绝不移动或清除它。`ready` 只描述正式文件。

收到 `FABRIC_PLAN_STALE` 后重新检查。`FABRIC_SERVER_TEMP` 提示已有临时下载，`FABRIC_SERVER_CONFLICT` 表示目标内容不一致，`FABRIC_PATH_UNSAFE` 表示无法核验本地路径。不会自动删除冲突文件。不能确认官方信息时返回 `FABRIC_SOURCE_UNAVAILABLE`。

### 核心缓存

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| GET | `/api/v1/sources/core-library` | 不限实例范围的 admin | 返回 `{items,operationId}`，列表包含文件名、来源、版本、构建、大小、缓存 SHA-256 及文件是否可用。 |
| GET | `/api/v1/sources/core-library/builds?source=…&gameVersion=…` | 不限实例范围的 admin | 返回该版本的官方构建列表，Vanilla 的发行版本即构建。 |
| POST | `/api/v1/sources/core-library/plan` | 不限实例范围的 admin + operate | 提交 `{source,gameVersion,build}`，返回 `{plan}`，包含文件、官方校验值和本次计划键。 |
| POST | `/api/v1/sources/core-library` | 不限实例范围的 admin + operate | 提交 `{source,gameVersion,build,expectedKey,confirm:true}`，返回 `202 {operation}`。下载前重新核对计划键。 |
| POST | `/api/v1/sources/core-library/{key}/verify` | 不限实例范围的 admin | 重新计算缓存文件的 SHA-256，成功返回 `{sha256,verified:true}`。 |
| POST | `/api/v1/sources/core-library/{key}/install-offline` | 本机完整静态管理员 | 提交 `{instanceId,expectedSha256,verifiedAtMs}`，返回 `202 {operation}`。只使用受管的本机核心文件。 |

核心缓存支持 Vanilla、Paper、Purpur、Folia、Forge 和 NeoForge。Forge、NeoForge 下载官方安装器，执行由实例流程另行确认。Fabric 生成的启动器缺少官方校验值，仍通过实例流程处理。实例安装复用缓存前重新比对官方校验值，并写入实例独立副本。Java 与核心库的任务通过通用操作 API 查询和取消，查询需要不限实例范围的 `read` 和 `admin`，取消还需要 `operate` 且仅在提交前有效。

### 离线使用已下载核心

仅允许不限实例范围、具备 `read`、`operate` 和 `admin` 的本机直连静态管理员。具备能力时核心列表返回 `canInstallOffline: true`，符合条件的单个条目附带 `offlineVerifiedAtMs`。展示时间使用本地时区，提交时必须原样带回毫秒时间戳。未提供上述信息时隐藏安装入口。

- 支持经官方核对的 Mojang 原版、Paper 和 Folia 服务端 JAR。已有缓存通过 `/plan` 核对同一选择和键，再确认全局核心下载即可续用。命中完整缓存时不传输文件内容。单独调用 `/verify` 不会签发离线安装凭证。
- 「新建匹配实例」复用 `POST /api/v1/instances`。只提交名称、固定的游戏版本、对应的核心类型（`mojang` 映射到 `vanilla`）和端口（`null` 表示自动分配）。以服务端返回的 ID 回读实例与启动条件。创建请求不安装核心，需要用户再次确认。响应丢失时刷新列表，不自动重发。
- 安装请求只接受目标实例 ID、文件 SHA-256 和来源核验时间。服务端复查保存的来源记录、文件身份与完整内容。实例须停服、核心类型和版本匹配，且没有冲突文件、安装记录、活动锁或其他变更。不会执行 JAR、绑定 Java、接受协议或启动实例。
- 收到 `202` 后按原操作 ID 查询 `core.install`。操作成功后复查启动检查中的核心登记信息。断开时先核对任务和目标，避免自动重发。选择或摘要变化返回 `412 CORE_LIBRARY_SELECTION_CHANGED`。缺少可信记录时返回 `409 CORE_LIBRARY_UNVERIFIED`，目标不匹配或非空分别返回 `409 CORE_TARGET_MISMATCH` 和 `409 CORE_TARGET_NOT_EMPTY`。遇到并发变化请重新读取列表。

### 下载文件管理

`GET /api/v1/download-resources?kind=…&id=…&instanceId=…` 返回归属、相对位置、显示名称与备注、以及适用的移除预检。资源类型包括全局 Java（`runtime`）、共享核心（`core-cache`）、实例当前核心（`core`）、已登记组件（`component`）、加载器安装器（`installer`）、整合包归档（`archive`）、清单中的导入模组（`imported-mod`）和导入收件箱原件（`inbox-file`）。实例当前核心直接以实例 ID 作为 `id`。组件、安装器、归档和导入模组需另传 `instanceId`。

管理信息用 `PATCH` 提交 `{annotation:{title,note},expectedRevision}`。需要 `read`、`operate` 和当前实例授权。全局资源还需不限实例范围的 `admin`。管理信息独立存储，配置文件在实例配置或插件设置编辑器中修改。

共享缓存用相同路径的 `DELETE` 提交 `{confirm:true,expectedRevision}`。需要不限实例范围的 `read`、`operate` 和 `admin`。任务进行中或未完成的迁移依赖该缓存时禁止移除。缓存移除保留实例副本。Java 仍用回收预检及恢复接口，已登记组件仍用停服后带修订值的组件移除接口。启动回执保护实例当前核心。来源记录与用户原件保留。

Finder 定位通过签发给当前 macOS 应用的私有 Unix 套接字处理。桌面壳取得并核对文件身份后调用 Finder。HTTP 只返回相对位置，常规浏览器不提供 Finder 操作。

### 本机游戏状态检查

`GET /api/v1/instances/{id}/join-check` 仅接受实例 ID。不接受目标地址、查询串、正文或 Range。配对、远程和受限会话不能使用。返回一次状态采样，不会自动重试或写回配置。

| 字段 | 含义 |
| --- | --- |
| `status` | `starting`、`stopping`、`stopped`、`unowned`、`disabled`、`unresponsive`、`ready` 或 `version-mismatch` |
| `port`、`listenerOwned` | 配置端口，以及能否确认本轮托管进程拥有监听 |
| `gameVersion`、`reportedVersion`、`protocol` | 配置版本、可识别的响应版本和协议编号。缺失或无法解析时相应字段为 `null` |
| `online`、`max`、`sampledAtMs` | 玩家数与上限可以为 `null`，最后一项是服务端采样时间戳，单位为毫秒 |

游戏进程启动后的前 120 秒内，如果尚未成功收到状态且暂时无法确认已接收连接的归属，返回 `starting`，不发送游戏握手。进程已就绪或窗口已过时，归属无法确认会返回 `unowned`。即使拿到响应，复查监听归属失败也会丢弃响应，返回 `unowned`。

`ready` 只表示游戏状态查询成功。检查期间进程、实例或配置变化时会拒绝旧响应。对同一实例进行中的查询可共享一次采样，过于频繁会得到 HTTP 429 和 `JOIN_CHECK_BUSY`。不返回进程标识、玩家姓名、原始消息或本机路径。游戏邀请在前端生成，不需要传入地址。

### 玩家客户端包

三个 GET 均需要 read、operate 和该实例的访问权，结果返回前会再次检查权限。实例 ID 为小写 UUID。详情见[支持范围及隐私说明](CLIENT_PACK.md)。

| 路径 | 响应 |
| --- | --- |
| `/api/v1/instances/{id}/client-pack` | 读取生成计划。先判断 `ready`，不满足条件时展示 `code` 和 `message`。就绪时使用 `versionId` 关联稍后的下载。 |
| `/api/v1/instances/{id}/client-pack/download` | 生成 ZIP 格式的 `.mrpack`，可传含双引号的 `If-Match` 锁定预览版本。成功附加 `ETag`、`Content-Disposition` 和 `X-BlockIsle-SHA256`，不缓存。条件失效或不能导出时返回冲突，重新检查后再下载。 |
| `/api/v1/instances/{id}/client-pack/kit` | 仅在 `meta.capabilities.clientPackKit=true` 时使用，无查询参数。返回最多 8 MiB 的 [玩家套件](CLIENT_PACK.md#一次发给玩家所需的文件)。沿用清单的 `If-Match`、`ETag`，套件字节以独立的 `X-BlockIsle-SHA256` 和长度核对。离线工具无法安全读取时返回 503。 |
| `/api/v1/instances/{id}/client-pack/kit-mods` | 仅在 `meta.capabilities.clientPackKitMods=true` 时使用。同样不带查询参数。核对清单后携带 `If-Match` 请求附加下载页的五文件 ZIP。响应头、文件名和 8 MiB 上限沿用普通套件，独立校验整个 ZIP。任一页面无法安全读取时返回 503。 |

#### 识别未登记的模组

仅当 `meta.localSession=true` 且 `meta.capabilities.clientPackDiscovery=true`，本机完整管理员可在用户主动操作后调用 `POST /api/v1/instances/{id}/client-pack/discover`。路径为小写 UUID，不带查询参数。使用 Bearer 令牌和 `application/json`，正文最多 512 字节。不能传入文件、摘要、URL 或额外字段。

| 发送的 JSON | 返回的 `discovery` 对象 |
| --- | --- |
| `{"action":"preview"}` | `{"count":8,"snapshot":"…"}`。只读本机清单，统计缺少来源的模组。数量为 0 时直接结束。 |
| `{"action":"lookup","snapshot":"…","consent":true}` | `{"count":8,"versions":["Ab12Cd34"],"unmatched":7}`。仅在用户看到本次范围并同意后调用。返回已匹配的公开版本编号，未匹配的文件保留计数。 |

`snapshot` 为 64 位小写十六进制随机串，绑定当前后台、会话、实例与扫描结果。5 分钟内仅能使用一次。查询前后会复核身份和文件状态。每个后台每分钟最多接受 24 次扫描、4 次查询，与导出和分享共用并发限制。查询失败后需要重新扫描和确认。409 表示预览过期、记录不一致、当前忙碌或文件无法检查。429 表示限流，502 表示核对未能完成。不要自动重试。

识别接口返回 429 或 502 时，可从 `error.details` 读取原因。仅在 `source` 为 `modrinth`、`step` 为 `files` 且 `action` 和当前请求一致时使用。

| 字段 | 含义 |
| --- | --- |
| `action` | `preview` 只扫描本机，`lookup` 是用户已确认的联网识别。 |
| `reason` | `local` 表示本机限制仍在生效。其他原因有 `timeout`、`dns`、`tls`、`policy`、`network`、`invalid` 和 `http`。本机扫描超时不能归因于 Modrinth。 |
| `upstreamStatus` | 仅当 `reason` 为 `http` 且确实收到上游响应时才有。上游 429 和 503 都可对应方屿接口的 429。 |
| `retryAfterMs` | 可选，表示当前操作至少还需等待的毫秒数，包含已生效的较长等待。识别时遇到上游 429 或 503 至少暂停联网查询一分钟。本机扫描和联网查询分别计数。 |

等待结束不代表原授权仍然有效。失败后必须重新扫描，向用户展示新的范围并再次征得同意。

查询按每批最多 40 个 SHA-512，向 [Modrinth](https://docs.modrinth.com/api/operations/versionsfromhashes/) 发送这些摘要与算法名。仅接受已公开且文件大小、SHA-512、SHA-1 和公开下载地址都能核对的唯一结果。候选编号仍须经用户填入，再走下方的 `reference` 接口。常规检查、导出、分享、领取均不会触发这次摘要查询。

#### 用公开版本编号核对手工模组

当 `meta.capabilities.clientPackReference=true`，管理端可在用户主动选择后调用以下三个 POST。三者都需要 read、operate 和该实例的访问权，读取请求后和返回前会复核同一会话。原 GET 和普通的 `pack-shares` 请求仍只使用已登记来源。用补充来源签发时，须显式提交同一组编号。

| 路径 | 用途 |
| --- | --- |
| `/api/v1/instances/{id}/client-pack/reference` | 预览。返回 200，结构同原 GET。成功时增加 `referenceMatches`，统计完整匹配的手工 JAR 数，含最终剔除的服务端专用文件。没有手工项时为 0。 |
| `/api/v1/instances/{id}/client-pack/reference/download` | 下载核对后的 `.mrpack`。 |
| `/api/v1/instances/{id}/client-pack/reference/kit` | 下载同一清单的四文件 ZIP 套件，另需 `clientPackKit=true`。 |
| `/api/v1/instances/{id}/client-pack/reference/kit-mods` | 下载附带模组下载页的五文件 ZIP，另需 `clientPackKitMods=true`。沿用普通套件的清单条件和版本编号。 |

每次提交相同的 `application/json` 对象，例如 `{"versions":["Ab12Cd34","Ef56Gh78"]}`。限 1 至 512 个不重复、区分大小写的 Modrinth 公开版本编号，每个编号为 8 位 ASCII 字母或数字。请求体最多 8 KiB，受后台更低的请求上限约束。禁止查询参数、其他字段和压缩正文。旧玩家包仅供操作端提取编号，不上传原包、地址、文件名、摘要或必需性标记。

仅当 Fabric、Forge 或 NeoForge 实例的 `mods` 顶层存在没有组件登记和原包记录的启用 JAR 时，后台才会按每批最多 40 个编号查询所选版本。后台只向 Modrinth 发送公开版本和项目编号，按本机文件大小、SHA-512 和 SHA-1 唯一匹配。多余的公开版本不会自动加入清单或补齐依赖。已登记文件和原包仍须通过原有核验，不会被候选替代。核对结果不写入实例、索引或持久缓存。

整个检查与普通导出和分享共用并发限制，同一实例最多 1 项，后台总计最多 3 项，检查时限 45 秒。预览失败时检查 `ready:false`、`code` 和 `message`。手工文件未匹配为 `SOURCE`，命中多个文件或内容重复为 `DUPLICATE`，公开记录不完整为 `METADATA`。不返回部分清单。

用户确认预览后，两种下载均须在 `If-Match` 中提交带双引号的 `versionId`（64 位小写十六进制）。缺少或格式错误返回 400。后台重新读取文件和公开资料，版本变化或核验未通过返回 409，详见 `error.details.code`。成功响应沿用对应 GET 的文件格式、校验头和缓存策略。

#### 给一名朋友分享已核对的客户端包

仅直接通过回环连接、用本机静态管理员凭据登录、具备不限实例的 read、operate 和 admin 权限时，`GET /api/v1/meta` 才返回顶层 `canManagePackShares: true`。字段缺省时继续使用普通导出。配对会话、临时看板、经代理转发或来自远端的请求均不能管理分享。

| 方法 | 路径 | 要求及响应 |
| --- | --- | --- |
| POST | `/api/v1/instances/{id}/pack-shares` | 用刚核对的预览提交 `{"versionId":"…","confirm":true}`。后台复用导出服务重新核对，成功返回 201 和 `{code,item}`。无法核对或版本已变返回 409，请重新预览。 |
| POST | `/api/v1/instances/{id}/pack-shares/reference` | 需要 `meta.capabilities.clientPackReferenceShare=true` 和同一组已核对的公开版本编号。提交 `{"versionId":"…","confirm":true,"versions":["…"]}`。成功返回与普通分享相同的 201 和 `{code,item}`。 |
| GET | `/api/v1/instances/{id}/pack-shares` | 返回 `{items:[item]}`，仅含本实例未领取且有效的分享，不返回领取码。 |
| DELETE | `/api/v1/instances/{id}/pack-shares/{shareId}` | 无正文。撤销未领取的分享，返回 `{"revoked":true}`。已领取的文件无法收回。 |
| POST | `/api/v1/pack-shares/redeem` | 无需登录，不带 Authorization 或 Cookie。仅提交 `{"code":"…"}`，成功直接返回 200 和 ZIP 文件。无效、过期、已领取、撤销、实例已删除均返回相同的 404。 |

补充来源签发接口的 JSON 正文最多 8192 字节，同时受后台正文上限约束。`versions` 包含 1 至 512 个不重复的 8 位英数字版本编号，沿用[手工模组核对规则](#用公开版本编号核对手工模组)。服务端会再次核对文件和来源，并比较用户确认的 `versionId`。编号仅用于本次生成，不写入分享条目。普通签发和领取的请求正文仍最多 512 字节。旧版后台不支持此接口时，请下载文件手动转交，不得自动改用普通签发。

`item` 仅含 `id`（撤销时的 `shareId`，32 位小写十六进制）、`versionId`、`createdAtMs`、`expiresAtMs`（Unix 毫秒）、`size`（实际包字节数）和 `sha256`（实际包摘要）。版本标识和文件摘要均为 64 位小写十六进制。分享冻结创建时生成的 `.mrpack`，实例更新不刷新旧包。需要新版本时请撤销旧分享并重新核对。领取不会联网检查模组或触发安装。

创建分享返回 409 时，若 `error.details.code` 为 `NETWORK` 或 `BUSY`，本次实时核对未完成，没有签发领取码。可保留预览，等用户再次确认后重试。其他冲突需重新核对清单。不要在响应丢失时自动重发创建请求。

领取页为 `/app/#get-pack`。领取码采用 `BP1-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX` 格式，X 为大写十六进制字符，仅在创建响应中显示一次。请单独转交，由朋友手动输入或粘贴。输入不区分大小写，可含空格和连字符，最多 64 个字符。不要放入链接、请求头、日志或持久存储。所有分享接口均不接受查询参数。各 POST 接口的正文限额见上文。

公开链接 `/app/#get-pack` 跳转到专用顶层页 `/app/player-receive.html#get-pack`。它不加载控制台和管理员会话。仅此领取文档允许子页保存由浏览器生成的 `blob:` 文件。领取请求由同源 Worker 发送，允许携带本站根地址作为 `Referer`，不发送页面位置或领取码作为来源。

玩家可在领取结果页主动打开 `GET /app/player-mods.html`。该静态入口只允许同源页面嵌入，接受无参数、无凭据、无分段和无请求正文的 GET 或 HEAD。响应与 `/app/BlockIsle-Mods.html` 内容相同，禁止缓存。浏览器隔离框架在独立源中工作，通过单次消息通道接收已校验的文件内容和固定名称，再次校验清单，用户选择下载后才请求 Modrinth CDN。此过程不会再次调用领取接口。独立工具仍禁止嵌入。

每码 15 分钟内仅可领取一次，后台重启失效。只在内存保留，含发送中的文件共限 8 份、8 MiB，单份最多 4 MiB。创建响应丢失时可在列表中撤销对应分享。领取在发送前即消耗，后台发送最长 60 秒，下载中断须重新申请。领取请求单独限每分钟 60 次，超限返回 429，不影响管理员或看板。

成功响应为 `application/zip`，带准确的 `Content-Length`、`Content-Disposition: attachment; filename="BlockIsle-client-<版本前12位>.mrpack"`、带双引号的完整版本 `ETag`、`X-BlockIsle-SHA256` 及 `Cache-Control: no-store`。

默认仅本机可用。远端领取沿用临时看板的远程开关和来源限制，需要自行准备可信的 HTTPS 入口，不会开启公网监听。反向代理须保留来源和转发标识，勿记录请求体或响应体。

### 下载中心

| 方法 | 路径 | 要求及响应 |
| --- | --- | --- |
| GET | `/api/v1/transfers` | read。返回 `items`、`canConfigure`、`canControlQueue`、`resumable`、`parallelism` 和 `limitKiBps`。全局任务仅未限定实例的管理员可见，实例和市场任务还按会话、实例授权及归属过滤。 |
| POST | `/api/v1/transfers/check-source` | 本机静态全局管理员。按需读取一个内置官方目录，返回可用性与耗时。 |
| GET | `/api/v1/transfers/history` | 本机静态全局管理员。无正文，按需读取下载记录。 |
| PUT | `/api/v1/transfers/history` | 同上。只接受 `{"enabled":true}` 或 `{"enabled":false}`。停用会同时清空保存的记录。 |
| POST | `/api/v1/transfers/history/clear` | 同上。提交 `{}`，清空记录，保留开关状态。 |
| GET | `/api/v1/transfers/partials` | 全局 read + operate + admin。无正文和查询参数。返回 `{items, sampledAtMs, availableBytes?, canExtend?}`，仅列出未被任务占用的保留断点。 |
| POST | `/api/v1/transfers/partials/{id}/extend` | 本机完整管理员。提交 `{"days":7}`，将一份断点的期限延至最后一次写入后 7 天。 |
| POST | `/api/v1/transfers/partials/{id}/plan` | 全局 read + operate + admin。提交 `{}`，联网核对原发行包，成功返回 `200 {plan}`。 |
| POST | `/api/v1/transfers/partials/{id}/resume` | 同上。仅提交 `{confirm:true,fingerprint}`，再次核对并创建全局库任务，返回 `202 {operation}`。 |
| DELETE | `/api/v1/transfers/partials/{id}` | 同上。使用列表中当前版本的标识，无正文和查询参数。清除该断点成功返回 200 和 `{"removed":true}`。 |
| GET | `/api/v1/transfers/pack-cache` | 不限实例的 read + operate + admin。无正文，按需读取整合包小文件缓存设置、用量和上限。 |
| PUT | `/api/v1/transfers/pack-cache` | 同上。只接受 `{"enabled":true}` 或 `{"enabled":false}`，成功返回更新后的设置和用量。 |
| POST | `/api/v1/transfers/pack-cache/clear` | 同上。只接受 `{"confirm":true}`，清理后返回设置和剩余用量。不会改动实例文件、原包、下载断点或其他缓存。 |
| PUT | `/api/v1/transfers/preferences` | 不限实例的 read + operate + admin。正文可传 `{"limitKiBps":2048}`、`{"parallelism":2}` 或同时传两项。还可传 `gameLimitKiBps`、`dailyLimit`。未传的设置保留。写入响应只扩展到请求包含的最新一组字段。 |
| POST | `/api/v1/transfers/{id}/pause` 或 `/api/v1/transfers/{id}/resume` | read + operate 及任务可见性，实例 Java 准备还需 admin。成功返回 `{"ok":true}`。当前阶段不可操作时刷新状态。 |
| POST | `/api/v1/transfers/{id}/bandwidth-priority` | 本机完整管理员[切换正在下载文件的带宽份额](#临时优先分配带宽)。 |
| POST | `/api/v1/transfers/{id}/reconnect` | 同单项暂停的权限。提交当前响应的 `revision`，每个任务最多接受一次。[请求和返回值](#手动重连当前下载) |
| POST | `/api/v1/transfers/pause-all` 或 `/api/v1/transfers/resume-all` | 无请求体，逐项应用单任务权限。返回 `{"changed":2}`，只计入实际切换状态的任务。重复调用时已符合目标状态的任务不计入。 |
| POST | `/api/v1/transfers/{id}/prioritize` | 不限实例的 read + operate + admin。无正文和查询参数。将等待中的下载移到当前会话可调度的首位，成功返回 200 和 `{"ok":true}`。 |

**手动检查官方目录。** 仅在本机直接访问、使用静态会话且拥有全局 read、operate、admin 权限时，下载列表才返回 `canCheckSources: true`。客户端还需核对 `canConfigure`。远程、配对、限定实例、旧后台及关闭中的后台不显示入口。

`POST /api/v1/transfers/check-source` 只接受一个 `source` 字段。路径不得带查询，拒绝重复字段、额外参数和压缩正文。客户端使用同源请求，不跟随重定向。仅允许 `mojang`（版本清单）、`paper`（Paper 版本目录）、`fabric`（游戏版本）、`forge`（推荐和最新构建）、`neoforge`（Maven 版本）、`modrinth`（固定搜索一项）、`adoptium`（Temurin 21）。不接受动态 URL、自定义源或版本参数。

```json
{"source":"fabric"}
```

检查完成时返回 HTTP 200。以下为一次响应中的结果字段示例。

```json
{"result":{"source":"fabric","status":"ok","elapsedMs":738,"checkedAtMs":1797328043658}}
```

- `status` 只取 `ok`、`timeout`、`network`、`tls`、`rate-limited`、`unavailable`、`invalid`。表示目录可读、超时、连接失败、证书异常、上游限流、服务不可用或数据异常。上游的响应内容和地址不会返回前端。
- `elapsedMs` 是本次目录请求所用的毫秒数，`checkedAtMs` 是完成时的 Unix 毫秒时间。可选的 `retryAfterMs` 指示下次可重试前至少还需等待的毫秒数。上游限流未给出可用等待时间时按 60 秒处理。
- 每个后台最多两项并行，同一来源检查结束后至少间隔 15 秒。检查中重复提交或本机额度已满返回 HTTP 429。它与上游的 `rate-limited` 分开显示。单次目录读取限时 12 秒，Mojang 最多 1 MiB，其他最多 256 KiB。断开请求后中止读取，不自动递交下一项。
- [操作方法和结果含义](DOWNLOADS.md#检查下载源)。目录可读不保证具体版本可安装、文件可达或传输速度。结果不写入下载记录。

**保存下载记录。** 仅支持此功能且直接在本机通过静态令牌验证的全局管理员能在 `GET /api/v1/transfers` 中收到 `canManageHistory: true`。要求 read、operate、admin 且未限定实例。旧版本、配对会话和代理转发均不提供此能力。历史接口不接受 URL 参数，不在队列轮询中加载保存的记录。

三个接口均返回 `200 {enabled,items}`。默认关闭，不回填旧任务。只保留开启后结束的最近 50 条受管下载，按首次结束顺序倒排。读取时重新检查当前实例和市场任务归属。删除实例、权限变化或记录损坏后可见条数可能减少。记录存储故障不改变下载结果，接口不可用时返回 `503 TRANSFER_HISTORY_UNAVAILABLE`。写请求的响应丢失时，先读当前状态。

每条记录含 `id`、`kind`、`state`（`succeeded`、`failed` 或 `cancelled`）、`createdAtMs`、`updatedAtMs`、`instanceId`、`instanceName`。全局任务的实例字段为 `null`。可选的 `receivedBytes`、`elapsedMs`、`resumedBytes` 表示本次实际接收、含排队和暂停的耗时、最近一次续传时已保存的字节数。字段缺失代表没有对应统计。

已核对的资源库记录可携带 `label` 和 `selection`。核心为 `{source,gameVersion,build}`，仅支持 `mojang`、`paper`、`folia` 的受支持构建。Java 为 `{major,architecture,version}`。从历史发起下载时，先调用当前资源库的 `/plan` 接口，Java 仅带主版本和架构。向用户展示新计划，确认后凭当前的 `expectedKey` 或 `expectedSha256` 提交新任务。不能用任务编号或旧版标签代替确认，不能自动重发请求。

有全局 read、operate 和 admin 权限且未限定实例的会话，可在列表中读取以下额外字段。

- 含 `gameLimitKiBps` 的设置响应也返回 `gameLimitKiBps`（0 关闭）、`effectiveLimitKiBps`（当前总上限）和 `limitReason`。原因值为 `disabled`、`idle`、`normal`、`game` 或 `daily`。开服限速与普通限速的单位和范围相同。
- 含 `dailyLimit` 的设置响应包含上述三项，另有 `dailyLimit`、`dailyLimitActive`、`serverTime`（后台本地 HH:mm）和 `serverTimeZone`。例如提交 `{"dailyLimit":{"start":"19:30","end":"01:00","limitKiBps":512}}`，每日从 19:30（含）到次日 01:00（不含）生效。时间按 24 小时制写为 HH:mm，起止不能相同，上限为 1 至 1048576 的整数。提交 `{"dailyLimit":null}` 关闭。
- 只有配置字段可写。三个上限取当前有效的最低值。时段内可能有更低的普通或开服上限，所以 `dailyLimitActive` 为 true 时，`limitReason` 未必是 `daily`。[用法和兼容性](DOWNLOADS.md)

当任务状态为 `retrying` 且能确定退避时间时，条目可附带 `retryInMs`（采样时距离下次可尝试的剩余毫秒数）和 `retryReason`（`rate-limit`、`unavailable` 或 `network`）。这两个字段只作进度提示。等待结束仍可能排队，请勿据此重新提交写操作。未提供或出现其他值时，显示通用的等待提示。

`limitKiBps` 为整数，0 表示不限速，1 至 1048576 表示所有受管文件共享的 KiB/s 上限。设置成功后对正在传输的文件也生效。`parallelism` 可选 1、2、4。新设置用于后续文件，具备动态调整能力时还会在当前已验证的分段下载中重新分配空闲连接。空对象、未知字段、非整数和越界值返回 400。同时有其他设置正在保存时返回 409。旧后台未提供限速和队列字段时不显示这些控制。

有全局配置权限且支持在途调整时，列表返回 `canAdjustParallelism: true`。正在分段传输的任务可带 `liveParallelism`，如 `{"target":2,"pending":5}`。其中 `target` 是此时的连接上限，`pending` 只统计尚未分给连接的区间，`connections` 仍为当前连接数。调低上限后，旧分段写完前 `connections` 可能暂时超过 `target`。没有待分配的分段时，调高上限不保证增加连接。整文件传输、等待首段验证、回退、暂停或已结束时可省略采样。字段缺失时不要用偏好推定实际连接数，客户端也不应重发下载请求。

`canControlQueue` 表示会话可使用批量暂停与恢复。批量暂停只处理请求到达时可见且可暂停的任务，不阻止后续提交。批量恢复只处理本会话此前批量暂停且现在仍可操作的任务（`batchPaused` 和 `pausable` 均为真）。单独暂停、其他会话暂停、不可取消的写入阶段和已结束的任务均跳过。有权操作的用户仍可逐项继续。

只有具备全局配置权限的会话才会收到 `canPrioritize: true`。列表中，`queuePosition` 按当前会话可见、可调度的下载从 1 连续编号，与列表展示顺序无关。仅在该能力存在且位置大于 1 时提供置顶。服务端重新检查会话和当前队列。权限不足返回 403，任务不可见或不存在返回 404，已在可调度首位或已无法置顶返回 409，客户端应刷新列表。

置顶仅调整等待来源操作名额的任务（`waiting`），例如核心下载、在线组件安装和市场整合包导入。隐藏任务、已暂停任务及非下载操作保留各自槽位，其余可调度任务保持相对顺序。已经释放名额并离队的暂停任务在恢复后重新排队。置顶不抢占正在执行的操作，不改变文件连接等待队列（`queued`，包括 Java 下载），也不保证下一次连接或完成的顺序。

分段文件写完后，完整列表的 `verifying` 项可带 `verification` 对象。例子为 `{"checkedBytes": 67108864, "totalBytes": 134217728}`，表示需要核对的 128 MiB 中，已有 64 MiB 从文件读出并参与全部摘要计算。两个值相等时仍须等待文件状态检查、摘要比对和最终提交。只有任务成功后才能确认完成。多文件组、单路续传前缀、缓存和精简列表省略该对象。不要用这两个值推算网速或调整断点。

`id` 对应原任务，取消使用原任务的接口。`bytes`、`total` 和 `resumedBytes` 按当前文件计，`speed` 为实际写入字节每秒，`eta` 为当前文件估计剩余秒数，无可靠估计时为 `null`。`meter` 为 `starting`（正在采样）、`active`（已有速率）、`stalled`（近期未写入）或 `null`（非下载阶段）。可选的 `slowRestarts` 是慢速分段触发的重连次数，当前每项任务只允许一次，触发后才返回 `1`。它与下载轮次 `attempt`、从磁盘恢复的 `resumedBytes` 分开统计。`connections` 是活动传输连接数，`files` 单独给出适用任务的文件进度。操作按钮应检查 `pausable`、`cancellable` 及 `state`。下载中心是运行期视图，后台重启后不恢复会话或重放命令。[分段条件、自动回退和断点有效期](DOWNLOADS.md)

下载列表中每项可带两个非负整数字段。顶层 `receivedBytes` 是本次任务通过受管下载器读取的文件正文总字节数，跨文件、并行连接与重试累计，不含断点存量、本地复用、元数据、协议开销或第三方安装器的网络请求。`elapsedMs` 由单调时钟计量，自任务登记开始，包含队列、暂停与处理时间，终态后冻结。缺少字段表示没有统计，不能用 `bytes`、时间戳之差或 0 代填。嵌套的 `pack.receivedBytes` 和 `libraries.receivedBytes` 保留原来的文件进度含义。[查看示例](DOWNLOADS.md#核对实际下载量)

普通下载列表返回 `reconnectRevision` 时，可以[请求手动重连](#手动重连当前下载)。`manualRestarts: 1` 表示本次任务已经接受过一次手动重连。它与慢速自动重连计数相互独立，不能据此断言重连成功。两者均不写入跨重启的历史，也不会出现在桌面紧凑摘要中。

普通下载列表中，可选正整数 `reassignedSegments` 表示本次任务运行期间已向空闲连接重新分配的段数。仅统计调度时划出的区间，不含初始分片、断点铺开和慢速重连。跨文件、暂停和任务内重试累计，不能解释为新增连接数或成功完成的分段数。为零时省略，紧凑摘要和跨重启保存的历史不包含它。

普通下载列表中，`handoffOverlapBytes` 为可选正整数。分段交接后，旧连接已经拉取的有效 206 正文可能越过新的分界。这里累计计算超出分界的字节，包括拉取后在等待限速额度时发生的交接。它是 `receivedBytes` 的子集，与 `reassignedSegments` 一样按整个任务累计。不含服务端仅写入发送队列的数据，也不能用接收量减文件大小反推。没有测到时省略。紧凑摘要和跨重启的历史不含此字段。

普通下载列表中，`retryWrittenBytes` 为可选正整数，记录当前任务在短时重试时从内存缓冲完成写入的字节。它属于本次 `receivedBytes`，不能再次累加。后续若需要从头下载，之前的统计仍保留，因此它也不代表最终节省的流量。未观察到复用时省略，紧凑摘要和跨重启保存的历史不包含它。[统计口径与示例](DOWNLOADS.md#接收量和文件大小为什么不同)

普通下载列表中，单个文件暂停时可带 `pauseCheckpoint`。状态 `saving` 表示正在收尾，`saved` 附带正整数 `bytes`，表示已经同步并读回核实的断点字节数，`unavailable` 表示本次没有可确认的断点。外层 `bytes` 仍停在暂停瞬间，最后几次写入完成后两者可能不同。不能用 `resumable` 或进度条推算保存量。继续、切换文件和完成后不保留此字段。并行文件窗口和紧凑摘要不包含该字段。断点可用性在恢复时重新检查。

对 `core.library.download` 和 `runtime.library.install`，展开分段面板后可用两次采样的段内写入增量除以 `elapsedMs` 增量（换算成秒）。只比较同一任务、同一文件和相同分段边界。两次都在传输且写入量未回退时才计算。重试、续传位置或慢速重连次数变化时重新采样。没有观测值就省略速率。仅剩一段时，界面显示它在整个文件中的序号和剩余字节。

多段文件在下载或暂停时可有 `segments`，按文件位置排列，含 2 至 24 项。每项的 `size` 是该段总字节数，`bytes` 是段内已写入字节数，`active` 表示该段正分配给传输任务。各段 `size` 和 `bytes` 合计分别等于当前文件的 `total` 和 `bytes`。暂停时所有 `active` 均为 `false`。分段边界和数量可以变化，不能把数组序号当成断点。快照不可用、回退和结束时省略该字段。

`core.installer.install` 的依赖阶段使用 `phase: "loader-libraries"`。可选 `libraries` 和 `libraryRate` 分别沿用下述 `pack` 和 `packRate` 的统计口径，覆盖同一批加载器依赖，不包含安装器本身或原版服务端。`libraries.completed` 统计已核对的独立副本，包含提取的内置依赖和命中缓存的文件。`libraries.reusedFiles` 仅统计依赖缓存命中。并行期间的文件名和当前文件进度只对应其中一个依赖。任务的 `files` 仍为 `null`。

多文件 `.mrpack` 导入任务可另有 `pack` 对象，原有当前文件字段和 `files` 保留。`pack.completed` 和 `pack.total` 分别为已完成和选中的文件数，`pack.verifiedBytes` 只计已通过校验的字节。`pack.receivedBytes` 为已校验字节加所有在途文件当前有效的接收字节。重试或重新开始小文件时可能回退，不重复累计网络流量。任一选中文件大小未知时，`pack.totalBytes` 为 `null`，此时按文件数展示进度，不推算整包字节百分比。

小文件批次沿用下载偏好 `parallelism`。选 1 时逐个下载，默认 2 时最多同时下载两份，手动选 4 时最多四份。仅以下连续小文件可以借用空位，大小须已知且小于 8 MiB。

- 整合包中的 Modrinth 官方 CDN 直接下载，地址不带查询参数或片段，同时提供 SHA-1 和 SHA-512。
- 受支持的 Forge / NeoForge 安装中已固定来源、大小、SHA-1 和 SHA-256 的外部依赖。内置依赖和已有缓存按原流程核对并复制。

只有同一批次独占下载名额且无人等待时才会借用。独立任务仍共用两个常规文件名额，所有连接共用当前生效的总限速。其他请求排队后不再补位，已有请求可在 750 毫秒内自然结束。若届时仍有等待者，系统中止多余的在途下载，已进入校验的文件继续收尾。空出的额外名额先收回，常规名额按原队列分配。中断的小文件稍后用常规名额从头下载。遇到上游 429 或 503 时遵守重试等待，停止该批次后续扩展。暂停、继续和取消仍作用于整个任务。大文件分段规则不变。

仅在至少两份小文件同时联网下载时返回 `pack.parallelFiles` 或 `libraries.parallelFiles`，值为实际数量 2、3 或 4。单文件分段下载时省略该字段。`connections` 为活动请求数。`bytes`、`total`、`attempt` 和文件速度始终对应同一个文件，当前文件完成或等待重试时可以切换。跨文件统计使用对应的 `pack` 和 `packRate` 或 `libraries` 和 `libraryRate`，不相加各次请求的字节数。

同一条任务还可带 `parallelProgress` 数组，每项仅含 `index`、`total`、`bytes`、`attempt`。`index` 是本组清单中的原始序号，从 1 开始。四连接导入可优先调度较大的小文件，请勿按数组位置重排编号。条目只描述当前联网传输的文件，不含文件名或 URL。校验、等待、回到单文件或使用旧版后台时，按已有的汇总字段显示进度。不要把数组字节再次加进总进度。

有多个选中文件且正在下载时，可选字段 `packRate` 包含 `speed`、`eta`、`meter`，单位和状态同上。速度汇总所有在途文件的实际网络传输，不计缓存复制。缺少整包总量时其 `eta` 为 `null`。展示总速时每项只选一组速度，优先使用 `packRate` 或 `libraryRate`，旧版仅有文件速度时注明「当前文件」。暂停、重试或限速变化会重新采样。预检后新建的在线包在实例登记前准备包内文件，进入提交区后不再接受取消。

#### 临时优先分配带宽

本机静态令牌的完整管理员从 `GET /api/v1/transfers` 的单个文件读取 `bandwidthPreference`。例如 `{"revision":481,"preferred":false}` 表示可以选择此文件。每个文件单独取号。有效总限速大于零且单文件 Java 或核心正在实际接收、可暂停时才有此字段。紧凑摘要、历史、配对和转发请求均不提供。

向 `POST /api/v1/transfers/{id}/bandwidth-priority` 发送 `{"revision":481,"preferred":true}` 选中目标并替换原选择。撤销时使用当前优先文件的最新 `revision`，将 `preferred` 设为 `false`。正文只接收这两个字段，版本必须为正安全整数，偏好必须为布尔值。拒绝查询参数、压缩或超过 128 字节的正文。

成功返回 `{"ok":true}`。过期、重复或任务变化时返回 409，任务已不可见时返回 404。完成后重新读取整个列表。断开或超时时也先重读，避免重复提交。暂停、重试、文件释放或取消限速都会结束本次选择。分配规则见[下载中心](DOWNLOADS.md#让急用的文件先下完)。

#### 手动重连当前下载

适用于 Java 和服务端核心的单文件分段下载。不改变全局设置，不打断其他任务。需要 `read`、`operate` 和原任务的可见权限。实例 Java 配置还要求 `admin`，资源库任务只对不限实例的管理员可见。

1. 读取 `GET /api/v1/transfers`。仅在下载中、只有一条活跃连接且当前响应可安全接替时，任务行才给出正整数 `reconnectRevision`。不要用进度、序号或任务 ID 代替。
2. 提交 `POST /api/v1/transfers/{id}/reconnect`，使用 `application/json`，正文只传 `{"revision":123}`，其中数值来自当前响应。不传查询参数。成功返回 `{"ok":true}`，代表已接受操作。之后重新读取进度和最终校验结果。
3. 正文错误返回 400，权限不足返回 403，任务不可见返回 404。响应已变化、正在本地写入、已暂停或已经手动重连过等情况返回 409。网络中断时先读回最新进度，不自动重发。

每个任务只接受一次。要求当前分段经过 206、明确长度和强 ETag 核对，连接已经持续至少 10 秒，本次文件已有写入，当前分段还差至少 2 MiB。新响应须匹配原来源、ETag、字节范围和长度。新来源返回整文件或文件身份有变化时拒绝接手。完整文件仍需通过原有摘要校验。

#### 整合包小文件复用

仅当 `GET /api/v1/meta` 的 `capabilities.packReuse === true` 且下载列表的 `canConfigure === true` 时提供管理入口。三个接口均不接受查询参数。成功返回 HTTP 200，示例响应如下。

```json
{"enabled":false,"available":true,"bytes":0,"files":0,"limitBytes":1073741824,"limitFiles":1024,"retentionHours":168}
```

`enabled` 默认关闭，保存在本机，后台重启后沿用。关闭即停止导入时的缓存读写，已有内容仍可查看用量或手动清理。清理不会关闭选项。开关和清理均不会发起下载、安装或重放导入任务。仅进入管理界面或主动刷新时查询用量，不随任务列表轮询。`available:false` 表示当前无法安全访问目录，计数不可用，不能据此判断已释放空间。权限不足返回 403，保存或清理冲突返回 409，请刷新后再试。

开启后，确认导入 `.mrpack` 时，只有直接来自 `https://cdn.modrinth.com/data/`、无查询参数或片段、明确声明大小且小于 8 MiB、提供有效 SHA-1 和 SHA-512 的文件才可复用。写入前核对下载来源和文件内容。缓存键由来源、长度及摘要计算，不记录完整网址、实例、任务或本机路径。命中时重新核验独立副本，损坏或不可用则回到原下载和校验流程。不会绕过实例授权、导入确认、端口分配或 EULA。未命中的网络传输继续共享限速。

缓存最多保留 1 GiB 和 1024 份，超额优先清理最早写入的文件。复用不会刷新写入时间。超过 7 天的文件不可复用，启用时在启动或后续访问时清扫。关闭期间保留在磁盘上的文件可手动清理。`bytes` 为受管文件长度之和，实际可回收磁盘空间可能不同。

发生复用时，任务的 `pack.reusedFiles` 和 `pack.reusedBytes` 分别为本次已复用文件数和字节数。它们已经包含在 `completed`、`verifiedBytes` 和 `receivedBytes` 中，不要重复累加，也不计入网络速度。单文件全部命中时也会返回 `pack`。未命中时沿用原有字段。

#### 保留的断点

只有 `instanceIds` 为 `null`、具备 read、operate、admin 三项权限且后台支持管理断点时，`GET /api/v1/transfers` 才包含 `canManagePartials: true`。字段缺省时不请求断点接口。管理员进入下载中心或主动刷新时按需查询，常规任务轮询不会扫描断点。

列表的 `sampledAtMs` 为本次采样时间。可选的 `availableBytes` 是下载卷当前可用的字节数，已扣除同一后台中该卷上正在分段下载的剩余字节，最低为零。缺失时表示没有可靠估算。只有已通过全局管理员检查的断点列表会返回此值，读取结束时重新核验授权。它会随其他写入变化，不能作为下载或解压成功的保证。

仅持本机静态令牌的完整管理员可收到 `canExtend: true`。配对或转发的请求无此权限。选择一份原始断点，向 `POST /api/v1/transfers/partials/{id}/extend` 提交 `{"days":7}`，正文最多 64 字节，不能附带其他参数。成功返回 `{"extended":true,"expiresAtMs":…}`，原 `id` 随即失效。遇到变化、占用、过期或重复延长时返回 409。成功或结果不明时重新读取列表，禁止自动重放。

每项仅含以下字段，时间均为 Unix 毫秒。

| 字段 | 含义 |
| --- | --- |
| `id` | 当前断点版本的 64 位小写十六进制不透明标识。断点变化或后台重启后请重新读取。 |
| `kind`、`label` | 下载任务类型和公开版本提示，分别可为 `null`。核心提示只用结构符合要求、与本地断点匹配的来源枚举和数字版本生成。须经 `plan` 重新核对官方信息。两者皆空时显示“旧版下载”。 |
| `resumeKind` | 可选。仅 `java`、`core` 可在下载中心直接核对。字段缺省时仍可从原入口重新选择相同文件。 |
| `bytes`、`total` | 有记录的已写区间合计字节数及文件总字节数，`bytes` 不超过 `total`。进度不能证明内容已通过校验，也不能用来计算磁盘实际占用。 |
| `lastWriteMs`、`expiresAtMs` | 最后写入时间及预计到期时间。默认保留 24 小时，受 1 GiB 和 32 份配额限制，可能提前清理。 |
| `extended` | 仅已延长的条目返回 `true`，从原 `lastWriteMs` 起算 7 天。保留原进度和清理顺序，续传写入新进度后恢复默认期限。 |

排队、下载、暂停和校验等任务占用的断点不可列出或删除。删除操作先丢弃未完成的数据，然后移除元数据。权限变化或 I/O 中断可能留下不能续传的孤立元数据，请刷新列表核对结果。标识格式错误返回 400。断点已变更、被占用、过期或已清理时返回 409，请刷新后重新核对。后台缺少管理能力时返回 404。读取结果返回前和实际删除前都会复核会话，未登录、已过期或已撤销返回 401，权限不足返回 403。

读取列表和删除均不联网。只有新建的全局资源库下载在断点中记录了可核对的公开版本选项时，才支持直接续传。支持本机版 Temurin，以及有明确大小、构建及官方校验值的 Vanilla（`mojang`）、Paper 和 Folia。实例安装、实例 Java 绑定、导入、自定义源和旧断点仍从原入口确认，不复用旧授权。断点接口不提供下载地址、凭据、ETag、文件路径、账户、存储键或实例标识。

1. 用户点击核对时才请求 `plan`。服务端重新读取官方元数据，Temurin 还会核对官方校验文件。此步骤不占用文件下载名额、不下载发行包、不安装。请求不能附加查询参数或传入来源、版本等选项。
2. `plan` 包含 `id`、`kind`（与所选条目的 `resumeKind` 一致）、`bytes`、`total`、`expiresAtMs`、`algorithm`（`sha512`、`sha256` 或 `sha1`）、`digest`（官方十六进制摘要）及一次性 `fingerprint`。仅 Java 返回 `java: {major,architecture,version}`，架构为 `arm64` 或 `x86_64`。仅核心返回 `core: {source,gameVersion,build}`，三个字段均为字符串。展示目标、校验值及剩余进度，提醒用户 Java 将安装到全局库，核心只写入资源库。
3. 用户明确同意后，将当前计划的 `fingerprint` 原样提交到该断点的 `resume`。它仅在同一后台和会话内有效，最多保留最近 32 份核对结果。后台重新查询官方来源，比对版本、构建、架构、文件地址、大小和摘要，在入队前复核权限、断点文件版本及有效期。确认成功后该断点的所有旧计划失效，不自动重发。新任务沿用原下载队列、限速、校验和入库流程，不绑定实例或启动游戏。
4. 官方版本已更新、断点已变更或正在使用等冲突返回 409，请刷新后重新核对，或回到资源库选择。官方信息暂时不可用时稍后重试核对。同一断点同时只能核对一次，后台至多并行核对两个断点，超过容量返回 429。排队后断点消失或被替换会使任务失败。只有核对匹配并实际请求原文件后，才可能因上游忽略 Range 或分段响应无效而从零接收同一文件。完整文件仍须校验，摘要不符会丢弃文件并报错，不会改下其他版本。

批量续传使用同一套逐项接口。界面一次最多选择 6 份，按列表顺序核对，最多两个请求并发。每项都要核对独立的 `id`、版本、大小、进度和凭据。确认后逐份提交，后台在接收每个请求时分别检查权限、官方版本和断点占用情况。一个请求成功不会替其他请求授权。

同一资源库只接受一项活动任务。Java 和核心可同时推进。客户端收到 202 时保留对应的任务 ID，等同库任务结束再提交下一份。收到 `CORE_LIBRARY_BUSY` 或 `JAVA_PROVISION_BUSY` 时请先核对下载队列。提交回执不明时停止后续提交，禁止自动重发。已接收的任务在关闭窗口后仍按原规则运行。

### 跟踪下载和安装

1. 全局库分别使用 `core.library.download` 和 `runtime.library.install`，`instanceId` 为 `null`。实例内官方 Java 使用 `runtime.provision`，普通核心使用 `core.install`。收到 202 后，请保存任务 ID，查询同一任务并核对类型及实例。全局库任务不通过公共事件流广播。
2. 全局提交响应丢失时，重新 GET 对应的 `/sources/core-library` 或 `/runtimes/library`。其中的 `operationId` 表示当前全局活动任务，可能来自另一窗口。若没有活动任务，请按版本和校验值核对库中记录。已知 ID 时以原任务结果为准。避免自动重发安装请求。
3. `progress.phase=download` 时查看 `bytes` 或 `done`，单位为字节。`total` 缺失或为零表示未知。可选 `attempt` 从 1 开始，表示连接次数。服务器忽略 Range 时可能重新从零接收。字节齐全后仍需完成校验和提交。仅 `succeeded` 表示成功，全局核心和 Java 的结果分别提供 `result.sha256` 和 `result.runtimeId`。
4. 网络、超时、空间及校验失败分别检查 `JAVA_DOWNLOAD_NETWORK`、`JAVA_DOWNLOAD_TIMEOUT`、`JAVA_DISK_FULL` 和 `JAVA_ADOPTIUM_CHECKSUM_MISMATCH`。核心缓存校验失败使用 `CORE_LIBRARY_CHECKSUM_FAILED`。对允许分段的文件，后台重启后从原入口重新授权匹配请求时可以复用已落盘区间。

### 操作/任务

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| GET | `/api/v1/operations/{opId}` | read | 返回 `{operation}`。按所属实例授权。无实例任务另需 admin，全局库任务要求不限实例范围，克隆需完整克隆权限。 |
| POST | `/api/v1/operations/{opId}/cancel` | operate | 核对实例授权。全局库另需不限实例范围的 admin，实例 Java 配置另需 admin，克隆需完整克隆权限。提交阶段返回 `OPERATION_COMMITTING`，其他不可取消任务返回 `OPERATION_NOT_CANCELLABLE`。 |
| GET | `/api/v1/instances/{id}/operations` | read + 实例授权 | 按创建时间倒序列出该实例的任务，支持 `limit`（1–50）、`state` 和 `cursor`。响应为 `{items,nextCursor}`。 |
| GET | `/api/v1/instances/{id}/operations/{opId}` | read + 实例授权 | 返回 `{operation}`。按实例 ID 与任务 ID 同时核对，名称、状态、阶段、进度、时间和错误码为公开字段。 |

`capabilities.instanceTasks` 表示实例任务查询可用。任务行展示实例、状态、阶段、进度或错误码及更新时间。下载阶段可附加 `transfer`。其中 `bytes` 和 `totalBytes` 分别表示已下载字节与总字节，总量未知时返回 `null`。任务页的日志入口打开同实例控制台。控制台的行号定位基于当前日志缓冲，记录已滚动淘汰时显示查找结果。

### 世界、存档和计划

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| GET | `/api/v1/instances/{id}/worlds` | read | 列出可选世界及警告，操作前核对世界 ID。 |
| GET | `/api/v1/instances/{id}/backups` | read | 按 `worldId`、`category` 筛选，使用 `limit` 和 `cursor` 分页。 |
| GET | `/api/v1/instances/{id}/backups/{backupId}/download` | read | 返回 MC-001 的 `.tar.gz`，媒体类型 `application/gzip`。响应为动态压缩流，最多 2 GiB。完整下载和[备份续传](#备份续传)均使用 200。没有压缩长度时按接收字节展示，取消应中止请求。 |
| POST | `/api/v1/instances/{id}/backups/import?worldId=…` | operate | 正文为 MC-001 导出的归档，发送 `Content-Type: application/gzip`。成功返回 `201 {snapshot}`，覆盖世界另行确认。 |
| GET | `/api/v1/instances/{id}/backups/{backupId}/restore` | read | 检查 `review` 的目标、差异、空间、`blockers` 和 `canRestore`。可恢复时将 `review.revision` 作为覆盖请求的 `expectedRevision`。 |
| GET / POST | `/api/v1/instances/{id}/schedules` | read / operate | 查询计划，或用 `{kind,rrule,timezone,enabled,snapshotOptions}` 创建保存（`save`）或备份（`snapshot`）计划。 |
| PATCH / DELETE | `/api/v1/instances/{id}/schedules/{scheduleId}` | operate | 调整计划、暂停或删除，暂停使用 `{enabled:false}`。 |
| POST | `/api/v1/instances/{id}/retention/preview`、`/retention/apply` | operate | 通用策略分别预览、执行，每次独立计算，返回 `{retention}`。 |
| POST | `/api/v1/instances/{id}/retention/scheduled-preview` | read + operate | 只读检查一个世界的自动备份，返回 `{review}`。 |
| POST | `/api/v1/instances/{id}/retention/scheduled-apply` | read + operate | 按一次性清单核对再执行，返回 `{cleanup}`。 |
| GET | `/api/v1/storage/instances/{id}/capabilities` | read | 当前实例能力 `{hotBackup: boolean}` |
| POST | `/api/v1/instances/{id}/backups` | operate | 手动快照 → HTTP 202 `{operation}`。停服可省略 `mode` 或使用 `"stopped"`，符合条件的运行中实例可显式使用 `"hot"` |
| GET | `/api/v1/instances/{instanceId}/backups/{backupId}` | read | 详情 + 清单摘要 |
| DELETE | `/api/v1/instances/{instanceId}/backups/{backupId}` | operate | 在锁内重新检查保护后删除，受保护时返回 409 STORAGE_SNAPSHOT_PROTECTED |
| POST | `/api/v1/instances/{instanceId}/backups/{backupId}/restore` | operate | 默认 `mode:"production"`，须先显式停服，先备份当前状态并校验哈希及空间，→ `202` Operation。不兼容返回 `409 STORAGE_RESTORE_VERSION_INCOMPATIBLE`，`confirmVersionChange:true` 也不能覆盖原世界。`mode:"sandbox"` 可经明确确认将不兼容数据复制到隔离目录，只返回测试结果，不替换原世界。其它 mode 返回 400 |

恢复预检后源或目标变化会返回 `409 STORAGE_RESTORE_REVIEW_CHANGED`，请重新核对。`STORAGE_RESTORE_RECOVERY_REQUIRED` 表示世界状态待确认。请保留世界和暂存目录，查询任务结果。`startup-eligibility` 的 `STORAGE_RESTORE_CLEAR` 未通过时禁止开服和克隆。

备份列表和详情包含 `deleteProtection`。`null` 表示当前无保护，仍需检查快照可用状态和删除响应。保护原因 `pre-restore` 表示恢复前保全，`referenced-by-restore` 表示已有恢复作业引用，`latest` 表示同一世界最新的可用快照。删除时重新计算，并在保护错误的 `details.reason` 中返回相同原因。

#### 备份续传

仍使用同一实例与备份的下载 GET。首次请求不带续传头，响应包含 `Content-Type: application/gzip`、对应备份 ID 的附件名、`Cache-Control: no-store` 和 `X-BlockIsle-Backup-Resume: v1`。缺少最后一项的旧版后台只支持完整下载。

收到部分压缩文件后若网络中断，客户端可带上一个 `X-BlockIsle-Backup-Resume: v1 <offset> <hex>`。字段间各用一个半角空格。

1. `offset` 是**从文件起点累计的压缩字节数**，十进制正整数，不含前导零，最大 2,147,483,648。
2. 将前缀从第 0 字节开始按 1,048,576 字节分块。依序计算每块的 SHA-256，末尾不足一块的部分单独计算。整除时没有额外空块。
3. 按顺序拼接各块的 32 字节二进制摘要。对拼接结果再计算一次 SHA-256，编码为 64 位小写十六进制得到 `hex`。

后台重新核对访问权限和快照，边压缩边验证前缀。只有完全匹配，才返回 200 并原样回显该请求头。正文只含剩余字节，若有 `Content-Length`，它也只表示剩余长度。恰好收到完整文件的客户端可收到空后缀。客户端必须核对回显、附件名、类型和长度，不接受 206、`Content-Range`、重定向或意外的全量响应。

请求头格式错误、重复，或与 `Range`、`If-Range` 混用时返回 400。偏移超过实际长度或前缀不符时返回 409。已发送正文后若快照校验失败，连接会中断。取消时释放写锁和中间流。2 GiB 压缩上限和 8 GiB 原始文件上限均按整份归档计算。

#### 自动备份清理

在 `meta.capabilities.scheduledCleanup === true` 时使用两条专用路由。两步都要求同一有效会话、实例访问权和 `read`、`operate`，提交 JSON，不能附加查询参数。不要在不支持这些接口的后台回退到通用的 `retention/apply`。

1. 向 `POST /api/v1/instances/{id}/retention/scheduled-preview` 提交 `{worldId, policy}`。世界编号为该实例的已登记 UUID。只计算该世界已就绪的 `scheduled` 备份，包含该世界其他计划生成的自动备份。无论是否有正在运行的计划，预览和一次性清理都不修改计划。
2. 将 `review.items` 完整呈现给操作者。只有收到明确确认时，向同实例的 `POST /api/v1/instances/{id}/retention/scheduled-apply` 提交原 `worldId`、原 `policy`、`token: review.token` 和 `confirm: true`。不要记录或持久化令牌。
3. 核对 `cleanup.worldId` 以及 `cleanup.deletedIds`、`cleanup.skipped`。每个跳过项仅含 `snapshotId` 和 `code`。两份列表应准确覆盖清单中的待删项。部分成功不会回滚已完成的删除。遇到断线、异常或不完整回执，刷新历史再决定是否需要新预览。

`policy.keepLast` 必填，`maxAgeMs` 和 `maxTotalBytes` 可省略或为 `null`。数值用非负安全整数的十进制表示。可选 `protectIds` 为不重复的备份 UUID 数组。按天保留时明确传 `keepLast: 0`。同时提供份数和时间窗口时先保留任一窗口内的备份，再按容量上限淘汰不受保护的旧备份。最新自动备份、恢复引用与指定保护始终保留。每个请求最多 256 KiB，保护列表最多 4096 项。超过 4096 份可用自动备份时返回 `413 STORAGE_RETENTION_LIMIT`，不允许截断清理。

`review` 含 `worldId`、`evaluatedAtMs`、`expiresAtMs`、`token`、`items`。每项只有 `snapshotId`、`createdAtMs`、`totalBytes`、`action`、`reason`。逻辑大小不能直接当作可回收磁盘空间。保留原因为 `latest`、`referenced-by-restore`、`protected`、`keep-last` 或 `within-age`，删除原因为 `expired`、`over-capacity` 或 `excess-count`。

令牌只在当前后台内有效，最长 5 分钟。开始执行时消费一次。在锁内重新计算，发现清单、规则或保护变化，或令牌已过期、失效、重放时，返回 `409 STORAGE_RETENTION_STALE`。执行时仍逐份检查状态和保护。后台只在内存中保存有限数量的待确认信息，超出容量会淘汰最早的一条。

### AI 文件翻译与撤销（R7）

文件计划支持 JSON、文本和 Java properties、YAML、TOML 的单行展示字段。 `server.properties` 只允许翻译唯一的 `motd`。保留原键、注释、换行和占位符，保护策略字段与未选值。应用和撤销使用实例配置写锁，锁忙时可继续使用原凭据。

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| POST | `/api/v1/ai/plan-file` | operate + 实例 ACL | 接受允许类型的实例内文件。生成翻译计划可能外发文本，必须明确 `confirmOutbound:true`；仅计划，不写目标文件 |
| POST | `/api/v1/ai/apply-file` | 同上 + 原会话 | `{planId,confirm:true,challenge}` → `{applied:true,instanceId,relPath,beforeHash,afterHash,runId}`。写入前须能保留撤销凭证；容量不足返回 `429 ROLLBACK_CAPACITY`，不写目标文件 |
| POST | `/api/v1/ai/rollback-file` | 同上 + 原会话 | `{runId}` → `{rolledBack:true,runId,instanceId,relPath,restoredHash}`；只用同一会话成功应用后的 `runId`，不接收文件内容或路径、不调用翻译服务 |

句柄在进程内最长 10 分钟、一次性使用，进程重启即失效。陌生、过期或其他会话的 ID 不可用（`404 UNKNOWN_RUN`）；实例范围不符 `403`；根路径变动或文件不再等于翻译后哈希时拒绝（`409`）。一个获得执行权的请求即消费该句柄，后续不重试覆盖。撤销比较当前内容后原子替换目标；并非与任意外部编辑器之间的跨进程事务，也不是通用文件历史或崩溃恢复。

守护进程可通过本机 DSH bridge 使用 Bing 或 Google。将 `MC001_AI_DSH_ORIGIN` 设为 DSH 的 IPv4 回环 HTTP origin（含端口），将 `MC001_AI_DSH_TOKEN_ENV` 设为保存 bridge token 的环境变量名。DSH Host 配置仍须允许该 Host，并持有同一 token。DSH 与 OpenAI-compatible 配置互斥。客户端沿用原有的 `provider` 字段及外发确认流程。bridge token 只用于守护进程与 DSH 的 Authorization 请求头。文件计划最多外发 10 次，且受字符数、估算 token 数和共同限流约束。已验证译文按会话与实例缓存，最多保留 10 分钟，进程退出后清空。每次生成计划仍要求明确的外发确认。

### 认证

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/v1/auth/pair` | `{code,clientName}` → `{token,expiresAtMs,scopes}`；失败计数限流 |
| POST | `/api/v1/auth/revoke` | 撤销当前会话；admin 可撤销指定会话 |

## 6. 非目标与安全

- 不提供任意 shell/命令执行、任意文件写、SSRF 代理；下载走受控来源与重定向/内网地址校验。
- 不自动公网映射/改防火墙；默认无密码配对不成立（必须管理员生成配对码）。
- 新建和导入的受管实例初始化为 `eula=false`。导入时仅记录源包中的 EULA 信息，受管实例的文件由导入器独立创建。
- 在实例首启提示中阅读协议并打开本机 macOS 确认框。选择「我同意」后，同一实例的 `eula.txt`、文件摘要及同意审计一起生效。HTTP 和远程配对会话没有同意入口。已有有效历史记录继续可用。
- 启动资格和实际启服均校验当前文件与持久记录是否匹配，缺少有效同意时返回 `EULA_REQUIRED`。启动仍需单独确认当前核心回执。[Minecraft 官方协议](https://www.minecraft.net/en-us/eula)
- 世界目录只读浏览受限；文件写入仅经配置/组件/存档受控接口。

## 7. 前端联调

`GET /api/v1/meta` 返回当前会话的能力、限制和事件缓冲区信息。依赖本机配置、平台或实例权限的功能以实际响应为准。

### 启动与 token（开发期）

```sh
MC001_DATA_DIR=$(mktemp -d) MC001_PORT=31000 node backend/server/main.js
# token: $MC001_DATA_DIR/runtime/session-token（0600）或 MC001_TOKEN 环境变量
```

Vite dev server 代理 `target=http://127.0.0.1:31000`，并在代理层注入 `Authorization`（不要把 token 暴露到 URL/构建产物）；生产由后端静态托管。

### SSE 客户端

- 必须用 `fetch` + `ReadableStream`，`Authorization: Bearer`；**禁止 EventSource/URL token**。
- 有主题过滤能力时，方屿主界面订阅 `/api/v1/events?topics=instance`，旧后台仍用全局事件地址。收到 `stream.reset` 或 `stream.dropped` 时同步实例列表和当前打开的详情。终端单独订阅当前实例的日志。日志重置会清空本地旧行、暂停快照和待显示的批次，并重新读取历史。日志缺口通过 `stream.dropped` 计数。
- 事件流和日志流各自维护重连计时器与编号。收到任意非空数据块（包括心跳）都能延续连接。静默 60 秒后中止本次读取并重连。手动重连会取消等待，继续使用当前会话的编号和后台标识。
- `topics` 用逗号前缀过滤（`instance,log,operation,storage,java`）。

### 静态托管 `/app`

- 玩家模组核对入口为 `/app/#check-pack`。清单和 JAR 只在浏览器内处理，没有文件上传接口。网页通过同源 `GET /app/BlockIsle-Check.html` 保存离线版，响应保持在线 CSP 并设置附件文件名。离线文档使用单独的哈希 CSP，不需要连接后台。

- 后端同源托管 `frontend/dist`。`index.html` 使用 `no-cache`，带哈希的资源使用一年不可变缓存。静态页面保留 CSP 和 `nosniff`。
- 仅 `/app/assets/` 下的 JS、CSS 根据 `Accept-Encoding` 协商预压缩 gzip 或原文件，响应带 `Vary: Accept-Encoding, Origin`。HEAD 与 GET 返回对应表示的长度，HEAD 无正文。两种表示均不可接受时返回 406。请求原资源路径，禁止直接访问压缩副本。
- 静态壳、`/health` 和一次性配对码兑换无需现有会话。业务接口须携带相应授权，避免向其他来源转发凭据。API、会话和下载文件不参与静态压缩。

## 9. 内部模块契约（sources / storage / runtime）

- 目录归属：`<data>/cache/downloads/`（sources 下载暂存，可清）、`<data>/cache/artifacts/<sha256>/`（校验后不可变工件，0444、只读共享，禁止 hardlink 写）、`<data>/instances/.staging/<opId>/`（导入/恢复暂存，成功后原子 rename）、`<data>/instances/<id>/`（实例可变根）。
- Job/Operation 字段：`{id, kind, instanceId, state, progress:{phase,done,total,bytes}, steps:[{name,state,detail?}], error:{code,message}?}`；事件 `operation.progress` / `import.*` / `storage.*` 载荷与 Events 模型一致（含 seq/instanceId/operationId）。
- 实例路径边界：所有模块以 `instanceId` 解析 `rootDir`，读写前 `realpath` 校验前缀；拒绝绝对路径、`..`、越界 symlink、大小写/NFD 冲突。
- 下载/导入不得直接执行包内脚本/JAR；EULA 未同意不得启动需要同意的服务端。

## 10. Runtime 适配器接口（storage 用，最终签名）

```ts
runtime.get(instanceId): InstanceMeta
runtime.isRunning(instanceId): boolean
runtime.consoleCommand(instanceId, line, { expect?: RegExp, timeoutMs?: number }):
  Promise<{ matched: boolean, output: string, timedOut: boolean }>
runtime.adapterFor(instanceId): CoreSaveAdapter
interface CoreSaveAdapter {
  capability(): 'hot' | 'unsupported'
  quiesce(): Promise<{ evidence: string }>
  release(): Promise<void>
}
runtime.stop(instanceId, { graceful: true, timeoutMs: number }):
  Promise<{ stopped: boolean, pid: number | null, graceful: boolean,
            state: "stopping" | "stopped" | "failed", save: "confirmed" | "unconfirmed" }>
```

- 回显文本/正则由核心适配器维护，storage 不硬编码 `save-all flush` 等文本。
- 仅当 `capabilities.actions.stopTracking` 为真才使用短等待。普通 `stop` 可省略参数或传 `graceful:true`，`graceful:false` 返回 400。等待时间 `timeoutMs` 为 1–120000 的整数，默认 15000。重复请求共享对同一进程的一次停服命令，分别等待。超时和客户端断线均不会升级为强制结束。
- HTTP 202 的 `result.state=stopping` 表示仍在等待。用实例详情或事件确认最终状态。200 表示已结束，只有 `graceful:true` 且 `save:confirmed` 才能确认保存。未收到回执仍可能正常退出。详情中的 `stateReason` 区分 `stop-save-confirmed`、`stop-save-unconfirmed`、`stop-forced` 和 `stop-write-failed`。异常退出或写入失败返回 409。
- 官方 Folia 1.21.4 #6 按构建 SHA-256 识别，实例返回可选字段 `saveRestriction: "folia-shutdown-only"`。停服只发送 `stop`，同一进程的标准输出须按顺序确认调度器停止、世界保存、玩家数据保存、等待和完成 I/O，再正常退出。手动保存、新建或重新启用保存计划返回 409 和 `details.code=SAVE_UNSUPPORTED`。已有保存计划到期记录 `skipped` 和 `save-unsupported`，仍可暂停或删除。停服备份和保留策略不受影响。
- 已核验的 Vanilla 26.3 和[四个受管 Forge 系构建](MANAGED_LOADERS.md)在就绪后，手动保存、计划保存及普通停服均向同一进程依次发送带一次性标记的 `function`、`save-all flush`，停服时再接 `stop`。只接受同一进程标准输出中按序出现的标记、保存开始和完成三条完整回执。停服还须正常退出。服务器尚未就绪时只发送停服命令，保存状态仍为未确认。手动保存无法确认时返回 409 和 `details.code=SAVE_CONFIRM_UNAVAILABLE`。在线快照仍受独立的核心摘要及 Java 版本限制。
- `restart` 最多等待旧进程 60 秒。未确认保存并正常退出时返回 409 和 `details.code=RESTART_STOP_UNCONFIRMED`，即使稍后退出也不会自动启动。独立的 `kill` 校验权限、进程归属和热备互斥后才发送信号，等待退出后报告 `killed`，仍在等待返回 202。不会据此确认保存。
- `stop` 内部按 `pid + start_token + 所有权` 校验，storage 不得自行 kill。
- 事件仍走 `/api/v1/events`，`topics=storage` 过滤。

### APFS clone 事实（storage 实测，2026-11-17）

Node `fs.copyFile` 的 `COPYFILE_FICLONE` 在 macOS 上**不产生 clone**（静默全量复制，128 MiB 77–86 ms；`FICLONE_FORCE` 返回 ENOSYS）。真 clone 需 `cp -c`（≈2 ms/128 MiB）或 clonefile(2)。因此：同卷 clone 只作为**可选加速**（受控 `cp -c` 子进程），失败/跨卷自动 fallback 全量流式复制；正确性来自 quiesce + manifest hash + staging→原子 rename，不依赖 clone。

### 模块路由挂载

后端对 `/api/v1/storage|imports|sources|ai/...` 前缀会尝试加载 `backend/<name>/routes.mjs`，其导出：

```ts
export async function handle({ req, res, url, session, parts, services, config, bus }): Promise<boolean>
```

返回 `true` 表示已写响应；模块必须自行按 `session.instanceIds` 做实例 ACL，不得自带 HTTP server/端口。
