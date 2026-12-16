# 方屿 BlockIsle 开发与 AI 协作指南

此文档供在本仓库内定位代码、修改功能和验证改动的开发工具使用。用户操作步骤见[中文使用说明](README.md)。

## Mac 版本号与升级

`desktop/shell/bundle-version.mjs` 和已安装的 `ReleaseUpdate.swift` 都要求次版本、补丁号最多两位。次版本到 99 后，下一次功能更新递增主版本并把后两段归零。保持应用标识和原数据目录，分别检查旧版升新版、两种架构的文件名及校验值。不要仅修改新客户端的解析器，旧客户端还要能发现更新。

## 入口与数据流

| 要修改的行为 | 从这里开始 | 验证入口 |
| --- | --- | --- |
| 本机窗口、菜单、应用启动与重连 | [Swift 桌面入口](desktop/shell/MC001Shell.swift)、[本机控制通道](backend/server/desktop-control.js) | [桌面构建与冒烟测试](desktop/shell/build_and_smoke.sh) |
| 原生轻量看板、菜单栏、窗口切换 | [AppKit 看板](desktop/shell/GlanceView.swift)、[私有桌面套接字](backend/server/desktop-control.js) | [数据格式](tests/release/glance.test.mjs)、[权限与数量](backend/tests/desktop-glance.test.js)、[双向切换](desktop/shell/smoke.mjs) |
| 进服检查与游戏邀请 | [进程与套接字核对](backend/runtime/join-check.js)、[本机对话框](frontend/src/features/instances/JoinDialog.tsx) | [测试](backend/tests/join-check.test.js)、[隔离游戏验证](tests/acceptance/join-check-live.mjs) |
| 玩家补充文件核对 | [清单与补充文件](frontend/src/features/player-check/MissingMods.tsx) | [在线与离线共用测试](frontend/src/features/player-check/PlayerCheckPage.test.tsx) |
| 本机换包比较与文件选择 | [套件校验](frontend/src/features/client-pack/archive-reader.ts)、[目录选择](frontend/src/features/player-check/folder.ts)、[只读比较](frontend/src/features/client-pack/compare.ts)、[原生选择](desktop/shell/ConsoleFilePurpose.swift) | [格式与资源上限](frontend/src/features/client-pack/compare.test.ts)、[选择与取消](tests/release/file-selection.test.mjs) |
| Mac 应用更新 | [DMG 下载与校验](desktop/shell/InstallerDownload.swift)、[下载状态](desktop/shell/InstallerTransfer.swift)、[更新窗口](desktop/shell/UpdatePanel.swift) | [重连和断点测试](tests/release/installer-download.test.mjs)、[界面状态测试](tests/release/installer-transfer.test.mjs) |
| 断点管理 | [分段暂存](backend/sources/transfer-store.mjs)、[资源库续传](backend/sources/resume-library.mjs)、[管理界面](frontend/src/features/transfers/SavedPartials.tsx)、[权限与接口](docs/API.md#保留的断点) | [HTTP 鉴权](backend/tests/partials.test.js)、[列表、续传与删除](frontend/src/features/transfers/SavedPartials.test.tsx) |
| 开服和时段限速 | [进程生命周期](backend/runtime/process-manager.js)、[传输策略](backend/sources/transfer-center.mjs) | [跨连接调速](tests/sources/node/game-limit.test.mjs)、[跨午夜、夏令时及无界面切换](tests/sources/node/daily-limit.test.mjs)、[浏览器](tests/ui/transfer-game-limit.mjs) |
| 访客临时看板与邀请 | [入口和专用 Worker](frontend/src/features/watch)、[授权](backend/auth/watch.js)、[HTTP 约定](docs/WATCH_API.md) | [接口测试](backend/tests/watch-http.test.js)、[独立浏览器](tests/ui/watch.mjs) |
| 页面、路由、请求与错误反馈 | [应用入口](frontend/src/app/App.tsx)、[功能页面](frontend/src/features)、[API 客户端](frontend/src/api) | 前端 Vitest 与生产构建 |
| HTTP、授权、数据库、实例进程 | [HTTP 应用](backend/server/app.js)、[会话](backend/auth)、[数据库](backend/db)、[实例运行时](backend/runtime) | [后端测试](backend/tests)与 [HTTP API](docs/API.md) |
| 下载、导入、已安装组件、世界备份 | [下载来源](backend/sources)、[导入](backend/imports)、[组件](backend/components)、[存档](backend/storage) | [来源测试](tests/sources)、[存储测试](tests/storage) |
| 插件字段翻译、服务设置与缓存 | [翻译服务](backend/ai)、[插件设置说明](docs/PLUGIN_SETTINGS.md) | [AI 测试](tests/ai)及对应后端与前端用例 |

修改持久化数据时先核对迁移及旧实例的读取路径。修改游戏端口时同时考虑数据库分配、属性文件和进程的实际监听。[端口更新协议](docs/INSTANCE_PORT_CHANGE.md)

访客看板入口为 `/app/#watch`。它在创建控制台组件前分流，独立 Worker 不复用管理员的请求客户端或凭证。只有已验证的本机管理员能签发或撤销邀请。原生轻量看板和可选的菜单栏图标只走已校验的桌面套接字。图标偏好为 `BlockIsleShowStatusItem`，默认关闭。`LaunchView.current` 仅在图标启用且 `BlockIsleOpenMenuOnly` 为真时返回 `.menu`，兼容 `BlockIsleOpenGlance`。仅菜单栏启动和临时收起限同版已验证后台。临时收起由用户确认，先撤销旧页面回调，再释放 WebView，保留菜单读取能力。再次打开控制台需重新核对同一后台的身份和凭据，临时图标随窗口恢复移除，不改启动偏好。默认关窗和最小化保留编辑内容。移除图标会清除仅菜单栏偏好。菜单每次展开时读取一次实例快照，收起时丢弃行和未完成的请求标识。

导航通过私有 `desktop.navigation` 读取同一次快照中的 `items`、`instanceIds`。按顺序严格一一对应，数量、唯一性、格式异常则禁用对应跳转。禁止按名称、行号或服务器返回的 URL 构造目标。原 `desktop.glance` 和访客页面仍不含这些 ID。冷启动跳转在正常的原后台核验与完整的页面加载后执行。已有页面须取得确认并重新核对窗口、页面、地址和会话状态，避开访客和离线工具页面。覆盖 [AppKit 实际点击](tests/release/StatusMenuChecks.swift) 及 [实包内两条跳转](desktop/shell/smoke.mjs)。

窗口菜单的独立偏好 `BlockIsleReleaseIdleConsole` 默认为假。启用后 `windowWillClose` 为同版、同源的本机首页创建一次性票据。30 秒后仅在同一窗口仍关闭时，在隔离的主框架读取 `data-idle-home` 和 `data-idle-list`，检查表单与会话存储状态，再核对窗口和票据后决定是否释放页面。已登录且在锁屏后推迟首次列表读取的空白首页也可释放。报错、筛选、非默认排序、保留的创建选项、工作区草稿及恢复中的会话均保留。重开、切换偏好或重建页面会使旧票据失效。验证用 `MC001_SHELL_SMOKE_IDLE_CLOSE=1` 搭配 `MC001_SHELL_SMOKE=1`、独立数据目录和可用随机端口。测试不会覆写用户偏好。独立进程偏好往返见 [StatusMenuChecks](tests/release/StatusMenuChecks.swift)。

可选 `countdowns` 按此快照的 `index` 关联最多 8 个实例，按 `sampledAtMs` 和剩余秒数计算预计本地时刻。访客页面不接收维护计划或下载信息。`desktop.glance` 的可选 `downloads` 和 `desktop.downloads` 使用 `TransferCenter.liveDownloads()` 的同一投影，仅返回分类计数、合计速度和可选的单任务 `progress`。文件、整包、加载器依赖分别核对字节口径，任一活跃任务还未取得样本时速度为 `null`。原生菜单栏的 `BlockIsleShowDownloadRate` 默认关闭，显式开启后安装图标，只经私有套接字按需读取 `desktop.downloads`，不触发实例或人数采样。上次读完后再等 2/5/15 秒，读取失败等 30 秒，睡眠或禁用时撤销计时器并拒收旧回调。移除图标同时清除速度偏好。下载数据不得出现在访客响应中。人数由 [共享定时器](backend/runtime/watch-sampling.js) 获取，访客请求只能读到有限时间内的计数。修改任一看板后，覆盖撤销、数据过期、空值和真实的 0 人，并验证没有额外的控制台请求。

## 主要修改路径

- [Modrinth 搜索](frontend/src/features/marketplace/useMarketplaceSearch.tsx)供资源市场和安装组件共用。市场按页切换，安装窗口追加。失败时保留原结果和准确的请求偏移，等待用户重试。换实例或权限变更要废弃旧结果和安装确认。核对本页时同步移除失效版本，只有本次核实且有权限的结果能生成计划。修改后同时跑 `src/features/marketplace` 和 `src/features/components`。

- [实时连接](docs/API.md#sse-客户端)的实例事件与单实例终端日志各有一条流。订阅代码在 [SseClient](frontend/src/api/sse.ts)，重连保留当前会话的事件编号和后台标识。服务端发送 `stream.reset` 时先发可重放起点的前一个编号，允许为 0。覆盖后台重启、空缓冲、编号重叠、断线重放和权限过滤的测试见 [sse-cursor.test.js](backend/tests/sse-cursor.test.js) 和 [sse-recovery.test.ts](frontend/src/api/sse-recovery.test.ts)。

- [启动内存](backend/runtime/instance-memory.js) 的 `capacity` 是只读快照，未绑定 Java 可为 `null`，旧后台可缺字段。[实例内存面板](frontend/src/features/instances/InstanceMemoryPanel.tsx) 分开展示已保存设置与草稿。修改估算公式时覆盖手动堆、自动最低需求、取整、同机其他实例预留和 1 MiB 边界。保留启动前再次采样，禁止把预览当作内存预留。参见 [HTTP 用例](backend/tests/instance-memory-http.test.js)。

- [队列顺序](backend/sources/operations.mjs)只在当前可见、可调度的任务之间变动。新增下载类型时同时测试不可见任务的位置、取消、排队暂停和恢复。[整合包进度](tests/sources/node/pack-progress.test.mjs)分文件与整包两层，两者共用写入量，不能相加。新建在线包先在私有目录准备内容，校验完成才进入[实例提交阶段](backend/imports/commit.mjs)。修改边界时请跑[中断、归档替换和回滚测试](tests/sources/node/deferred-pack.test.mjs)。
- [整合包并行](backend/sources/pack-window.mjs)按 1、2、4 档调度。四连接独占时最多四份小文件，排队后让位。四连接优先下载较大的模组，沿用原清单索引。每次导入只创建一个任务，全部校验通过后一次提交。改动时运行[整合包队列、失败与缓存测试](tests/sources/node/pack-parallel.test.mjs)和[停滞续传测试](tests/sources/node/stall-recovery.test.mjs)。验证额度等待与磁盘写入不计入断流，重试仍受原预算和哈希校验约束。
- 下载任务由 `OperationService` 注册到 [TransferCenter](backend/sources/transfer-center.mjs)，[分段传输](backend/sources/range-transfer.mjs) 和 [断点存储](backend/sources/transfer-store.mjs) 处理文件。保留原 Operation 的取消、提交和授权边界。切勿把临时签名 URL、授权头或本地路径存进公开摘要。运行[下载测试与基准](docs/DOWNLOADS.md)时记录来源是否支持 Range。
- [下载记录](frontend/src/features/transfers/TransferHistory.tsx)按当前会话可见的终态任务筛选。顶层 `receivedBytes` 只用于本次接收统计，允许大于文件大小，不能拿来计算进度。`elapsedMs` 含暂停和排队，不能代替速率采样。没有数据时省略统计。复制摘要使用固定类型和数字，禁止把任务对象、文件路径或原始错误直接拼进剪贴板。
- `core.installer.install` 通过 `downloading` 同时表达原版文件与启动依赖阶段。依赖的 `libraryIndex` 只指当前输入。完成私有副本的哈希校验后才增加 `libraryVerified`，其中 `libraryReused` 仅统计已验证的缓存项。切换阶段清零。任务列表只转发可验证的数值摘要，旧后端的序号或字节比例都不能代替已校验项数。
- [加载器依赖](backend/sources/loader-libraries.mjs)在同一批小文件中先校验缓存副本，再把缺少项的原始下标交给下载调度。内嵌成员、大文件、单连接及限流降级仍各自处理。用 `node tests/sources/node/loader-cache-benchmark.mjs` 对比合成 TLS 传输。追加 `--first-gap` 可单测首个命中间隔，追加 `--baseline` 会从本地 Git 读取旧实现，需要完整历史。
- 仅在 `capabilities.events.downloadSummary === true` 时订阅 `/api/v1/events?topics=instance,downloads.summary`。额外的 `downloads.summary` 是独立于事件回放的即时读数，`data` 为空闲时的 JSON `null` 或当前会话可见的计数、速率和可选的单项进度。始终不带 `id`，不得更新重连游标或触发实例刷新。所有订阅共用活动采样，无在途任务时停止采样。实例权限、已删除状态和市场安装的提交者约束要与下载列表保持一致。
- [分段快照](backend/sources/range-progress.mjs)按当前文件位置返回字节计数，暂停时冻结。多文件的 `libraries` 和 `pack` 互斥，组速率不能与单文件速率重复相加。相关测试见 [loader-throughput](tests/sources/node/loader-throughput.test.mjs) 与 [浏览器传输测试](tests/ui/transfer-retry.mjs)。
- [延长断点](docs/API.md#保留的断点)仅允许本机完整管理员对未占用、未过期的同一对文件操作一次。以原进度的写入时间计算 7 天，保留 1 GiB 和 32 份配额，修改后必须重读新标识。保持清理、续传与列表的到期判断一致。相关测试见[存储](tests/sources/node/partials.test.mjs)、[HTTP](backend/tests/partials.test.js)和[界面](frontend/src/features/transfers/SavedPartials.test.tsx)。
- [双路下载的最后几兆](docs/DOWNLOAD_BALANCING.md#双路下载的最后几兆)要求 `SlowTail.helperRate` 和 `completedPair` 同时成立。只在首次尝试的两次常规交接后，给原连接剩下的 1.5 至 4 MiB 再分出一个小区间。保留四次交接、一次慢速重连和原有任务并发上限。用 [range-opening](tests/sources/node/range-opening.test.mjs) 和 [range-weight-benchmark](tests/sources/node/range-weight-benchmark.mjs) 覆盖普通、抖动、速度反转和均速场景。
- [双路首次交接](backend/sources/range-balance.mjs)使用同一响应的前后两段速率。验证来源和强 ETag，并把限速、写入等待、短促峰值排除在外。首次交接量扩大时，记录接手段和原段的实际速度，等原段完成后再判定是否值得重连。重连机会与尾段共享。基准与持续降速对照见[接手分段后反而变慢](docs/DOWNLOAD_BALANCING.md#接手分段后反而变慢)。改动时保留对照、反转及恢复场景，运行[首次分段测试](tests/sources/node/range-opening.test.mjs)和 `tests/sources/node/range-*.test.mjs`。
- [下载磁盘空间](backend/sources/range-space.mjs)按目标卷的可用块和所有同卷活跃分段下载的剩余字节估算。未获得可信采样时省略 `availableBytes`。仅全局管理员的断点列表返回该值，发布前复核会话。空间不足时要保留可信的旧检查点，切换完整响应、主动取消、校验失败时禁止复用错误数据。运行[写盘和恢复](tests/sources/node/range-space.test.mjs)、[断点权限](backend/tests/partials.test.js)和[断点面板](frontend/src/features/transfers/SavedPartials.test.tsx)测试。
- 暂停时的文件进度和分段快照保持冻结。普通列表可选的 `pauseCheckpoint` 只在 `saved` 时报告落盘的字节数。不要从 `resumable`、`receivedBytes` 或冻结值推算。见[暂停写入与恢复测试](tests/sources/node/pause-checkpoint.test.mjs)。
- 文件重试使用[统一的时间和次数限制](backend/sources/download-budget.mjs)。以单调时间计算剩余等待，暂停和重新排队不能缩短来源的 Retry-After。界面只使用服务器的任务快照，不在客户端重发操作。见[调度回归](tests/sources/node/retry-lane.test.mjs)和[浏览器回归](tests/ui/transfer-retry.mjs)。
- [终端日志](frontend/src/features/console/ConsolePanel.tsx)按后台和实例分开处理。连接重置要同时丢弃延迟批次、暂停快照和旧序号。[搜索和分页](frontend/src/features/console/LogReader.tsx)仅处理当前页的内存数据。普通文本按行匹配，不拼正则、不解析 HTML、不缓存查询。最多保留 2,000 行并显示其中 160 行。定位行号仍走带游标的读取接口。改动后检查 [组件测试](frontend/src/features/console/LogReader.test.tsx) 和 [Chrome 实例导航](tests/ui/instance-navigation.mjs)，保留命令草稿及新旧日志隔离。
- [分段交接](docs/DOWNLOAD_BALANCING.md#为什么多接收了几千字节)要分开记录分出的段数 `reassignedSegments` 和旧连接越过新边界的读取量 `handoffOverlapBytes`。后者已计入 `receivedBytes`。禁止从文件大小差值反推。用 [受控边界测试](tests/sources/node/range-handoff-cost.test.mjs) 核对交接、分次发放额度和写盘边界。
- [交接位置的调整](docs/DOWNLOAD_BALANCING.md#怎样减少交接时的重复读取)只在同一条 206 响应的当前观察窗口内预测。核对 [边界保护](tests/sources/node/range-boundary.test.mjs) 与 [可复现对照](tests/sources/node/range-boundary-benchmark.mjs)。不能把预估的节省量从真实接收量中扣除。
- [分段短时重试](docs/DOWNLOAD_BALANCING.md#短时重试怎样减少重复读取)只在同一文件的内存里暂存限速等待被打断的片段。保持强 ETag、声明长度、区间、额度和最后的文件摘要校验。缓冲写入是接收量的子集。修改后运行 [中断回放](tests/sources/node/range-replay.test.mjs) 和 [分段交接](tests/sources/node/range-handoff-cost.test.mjs)。
- [官方目录报错](docs/API.md#官方目录读取错误)由 [catalog-feedback](backend/sources/catalog-feedback.mjs) 标记出处和步骤。[CatalogRecovery](frontend/src/features/transfers/CatalogRecovery.tsx) 仅接收读操作回调。勿把安装或入队函数当成重试，勿把本机 502 当作上游响应，勿启用会在上游等待期内重发的通用重试。维护时运行 [UI 回归用例](frontend/src/features/transfers/CatalogRecovery.test.tsx)。
- [Modrinth 目录读取](backend/sources/providers/modrinth.mjs)只在确定官方来源和实际失败步骤后传递诊断。读取 `error.details`、部分结果的 `verificationIssue` 和组件计划的 `blockers[].details`，不从错误文案、搜索词或 URL 推断原因。取消过期的搜索。搜索和计划读取共用[按客户端隔离的等待时间](frontend/src/features/marketplace/catalogWait.ts)，HTTP 502 可能包装上游 429，禁止通用 GET 自动重试绕过等待。保留指定版本及前置安装的独立确认。相关测试见 [来源检查](backend/tests/provider-checks.test.js) 和 [组件计划](backend/tests/component-updates.test.js)。
- [手动检查官方目录](docs/DOWNLOADS.md#检查下载源)由 [SourceChecks](frontend/src/features/transfers/SourceChecks.tsx) 调用固定枚举的 `POST /api/v1/transfers/check-source`。[服务端实现](backend/sources/provider-checks.mjs)使用已有网络约束，检查目录结构。禁止传入 URL、转发任意响应、探测自定义源或在打开页面时自动发起请求。保留本机静态管理员限制、每个后台两项上限、逐来源冷却和取消逻辑。相关回归见 [后台测试](backend/tests/provider-checks.test.js) 和 [前端测试](frontend/src/features/transfers/SourceChecks.test.tsx)。
- 从已下载核心点「新建匹配实例」时，[通用创建表单](frontend/src/features/instances/CreateInstanceDialog.tsx)固定核心和游戏版本。保持创建、回读状态和确认安装三个步骤分离。用返回的 ID 读取实例详情与启动条件，支持同名及不在首屏的目标。丢失创建回执时禁止自动重发、按名称匹配或清理实例。回归见 [OfflineCoreDialog.test.tsx](frontend/src/features/library/OfflineCoreDialog.test.tsx)。
- [离线核心安装](docs/API.md#离线使用已下载核心)从 [核心库对话框](frontend/src/features/library/OfflineCoreDialog.tsx) 进入。[0038](backend/db/migrations/0038_core_library_receipt.sql) 记录独立于缓存索引的官方核验结果。[来源校验](backend/sources/core-library-proof.mjs)和[安装提交](backend/sources/offline-core.mjs)均在服务端完成。禁止凭旧索引或本机摘要签发授权。运行 `node --test backend/tests/offline-core.test.js` 并覆盖断网、缓存篡改、非空目标、取消与恢复。安装不等于可离线首启。
- [跨重启下载记录](docs/DOWNLOADS.md#重启后查看下载记录)由 [OperationService](backend/runtime/operations.js) 在首次终态写入[有界索引](backend/db/transfer-history.js)。[迁移 0037](backend/db/migrations/0037_transfer_history.sql) 默认不开启。保留本机静态管理员限制和读时实例、市场归属校验，不能把历史元数据当作下载授权。[再次下载](frontend/src/features/transfers/RepeatDownload.tsx) 用已核对的结构化参数重新查官方计划并单独确认。运行[接口测试](backend/tests/transfers.test.js)和[界面测试](frontend/src/features/transfers/SavedTransfers.test.tsx)，核对取消后的二次收尾、停用和重启。
- 下载吞吐回归失败时，先核对实际采样时长、排队和写盘进度。用 `node tests/sources/node/bandwidth-probe-benchmark.mjs source write retry pause` 在回环重放限速。查看 `overrunMs`、`longBudgetGaps` 与 `loopSamples`，最后一次长停顿可能超出事件循环直方图的采样期。回调停顿期间的 CPU 消耗可帮助排查原因，单凭一次停顿无法确定宿主调度状态。保持原始吞吐门槛和 75 ms 突发上限。
- [优先分配带宽](docs/API.md#临时优先分配带宽)只影响争用现有总限速的文件。[带宽分配器](backend/sources/bandwidth.mjs)按文件分配额度，[下载中心](backend/sources/transfer-center.mjs)校验活动响应、分配版本和任务状态。[选择控件](frontend/src/features/transfers/BandwidthShare.tsx)从普通列表读取每个文件的 `bandwidthPreference`，提交后重读，禁止自动重放。排队顺序、分段数和持久偏好分别管理。
- [下载中调整连接数](docs/DOWNLOADS.md#下载中调整连接数)沿用 `PUT /api/v1/transfers/preferences`。只有 `canAdjustParallelism`、`canConfigure`、`resumable` 均为真且采样有效时，才从[连接数按钮](frontend/src/features/transfers/LiveConnections.tsx)跳转设置。采样来自 [TransferCenter](backend/sources/transfer-center.mjs) 和[分段传输](backend/sources/range-transfer.mjs)。区分目标上限、实际连接和未领分段，切换时不能重置退避预算、重复写入或突破共享限速。跑 [HTTP 回归](tests/sources/node/transfers.test.mjs) 和[在途切换实验](tests/sources/transfer-live-bench.mjs)，同时检查前端只读会话与旧后台。
- 下载中心读取完整列表中可选的 `verification`。仅分段文件最后一次从磁盘计算摘要时提供。使用 [diskVerification](frontend/src/features/transfers/FileProgress.tsx) 检查阶段、总量和范围，读取完成仍须等待比对。没有计数时不推算进度。保留精简接口和旧客户端字段。缺失的时间戳不应影响其他行。改动后运行 [磁盘完整性测试](tests/sources/node/range-verification.test.mjs)。
- [速度回看](frontend/src/features/transfers/SpeedTrend.tsx)复用下载列表的时间和可见任务速度，只在页面内保存最近 30 秒，最多 76 点。权限变化时重建曲线，只有 `canConfigure` 才显示总上限。保持弹窗中的选点稳定，后台继续采样，无额外写请求。[速度分类](frontend/src/features/transfers/speedSamples.ts)仅保留六种固定类别的合计值与数量，不得存入任务标识、名称和来源。用任务行的同一个整包或依赖组速度，每个任务只计一次。降速比较跳过重新测速、已知上限切换与间隔超过 2.8 秒的采样点。类别消失只表示它退出下载状态。改动[共享限速器](backend/sources/bandwidth.mjs)后要同时验证公平调度、暂停取消和[回调集中到达时的表现](docs/DOWNLOAD_BALANCING.md#多个文件共享限速)。
- 对单文件下载的手动重连，先看 [HTTP 权限和响应范围](docs/API.md#手动重连当前下载)，再看 [分段接管测试](tests/sources/node/manual-reconnect.test.mjs)。重连请求必须绑定当前响应，传输中、暂停和恢复后的文件身份约束均由下载引擎维护。
- [尾段调度](backend/sources/range-balance.mjs)先分配空闲连接，有两个同源强校验样本时才按速度差调整分界，见[对照实验](docs/DOWNLOAD_BALANCING.md#快慢连接怎样分工)和[分段测试](tests/sources/node/range-weight.test.mjs)。仅剩一条持续慢速的响应时才考虑从已写入的偏移重连。限速和本地写盘不能当成网络降速。改动时运行[恢复测试](tests/sources/node/range-recovery.test.mjs)和[下载中心测试](frontend/src/features/transfers/TransfersPage.test.tsx)，同时检查请求区间、验证器、并发上限、收尾文件及摘要。
- [兼容版本](docs/API.md#查询模组或插件版本)由 [Modrinth 适配器](backend/sources/providers/modrinth.mjs)统一选取服务端文件。仅在核对发行文件时返回兼容版本列表。前端共享[版本校验](frontend/src/features/marketplace/releaseSelection.ts)与[版本选择器](frontend/src/features/marketplace/ReleasePicker.tsx)。切换时废弃原文件和确认，先看[异步回包测试](frontend/src/features/components/ComponentInstallDialog.release.test.tsx)。
- [前置安装](docs/API.md#安装新的前置项目)复用组件接口。`newProjectOnly` 的 [后端检查](backend/components/prerequisite.mjs)和[前端逐项确认](frontend/src/features/components/PrerequisiteDialog.tsx)同时生效。父计划按项目、版本和 SHA-512 重新获取，已确认升级时仍绑定当前 SHA-256。先读 [身份核对](frontend/src/features/components/prerequisites.ts)和[交互测试](frontend/src/features/components/PrerequisiteDialog.test.tsx)。Modrinth 同一个 JAR 同时声明 Paper 和 Velocity 时保留 Paper 支持，纯代理文件或有歧义的多文件发行仍拒绝。见[用例](backend/tests/modrinth-plugin-target.test.js)。
- [组件更新](docs/API.md#检查已安装组件更新)仅由用户触发。后端 [updates.mjs](backend/components/updates.mjs) 复核安装记录与实际文件，前端 [updateReview.ts](frontend/src/features/components/updateReview.ts) 对齐检查结果与升级计划。初查每批 16 项，手动补查每批 4 项，只处理尚无结果或暂时查询失败的组件。补查按本次点击的固定范围串行提交，校验整批后按组件 ID 合并。不可根据原始错误文本推断原因。保持权限、停服、锁内再次核对和原有升级方式兼容。测试入口见 [后端](backend/tests/component-updates.test.js) 与 [组件页](frontend/src/features/components/ComponentUpdates.test.tsx)。
- [插件检查](backend/components/plugin-audit.mjs)和 Fabric 共享受限线程。[接口和样例](docs/API.md#服务端插件检查)对应 Paper、Purpur、Folia，只按明确的必需声明给结论。保持 [面板](frontend/src/features/components/ComponentAuditPanel.tsx) 和返回值校验一致。已禁用列表只在当前实例本地筛选，不能按文件名猜插件或自动启用。
- [Forge 与 NeoForge 检查](backend/components/forge-audit.mjs)按物理服务端区分依赖，沿用组件检查线程及预算。[响应示例](docs/API.md#forge-与-neoforge-模组检查)中缺少前置和无法确认版本可同时出现。保留原始数字范围，不把 Maven 限定词强转成数值，也不要根据文件名推断已安装版本。
- [Fabric 检查](backend/components/fabric-audit.mjs) 只在用户发起时读取元数据。保持独立 worker 的大小、时限和并发限制，区分内嵌可选项、无法判断和已确认的问题。缺少前置只能在本地预填，搜索和安装都需要用户操作。
- [异常退出后维护](docs/API.md#异常退出后进入停服维护) 需要同一次退出、实例锁、读写权限、没有进程和未决恢复。不伪造停服保存记录。启用 `MC001_FABRIC_TEST_FAILURE=1` 可在已授权的隔离 Fabric 测试中验证真实故障与修复。
- [整合包连接](backend/sources/loader-connections.mjs) 只在一次导入内复用校验过的连接。修改后检查断线恢复、来源限制及[公网对照方法](docs/DOWNLOADS.md#实测同一整合包的连续下载)。
- [发放与撤销](backend/auth/pack-share-routes.js)由本机静态管理员操作。[快照](backend/auth/pack-shares.js)只保存在内存。受理前后都要复查管理权限、实例身份和清单版本。领取之前原子消耗授权，断开时释放容量。保留[并发、回放和权限测试](backend/tests/pack-shares.test.js)。
- [玩家领取页](frontend/src/features/pack-receive/ReceivePage.tsx)不加载管理面板。领取码只通过同源 POST 正文传递，禁止写入 URL、持久化、日志、诊断和通用 API 客户端。保留 [Worker 的校验与体积上限](frontend/src/features/pack-receive/transport.ts)和 [Vite 代理例外](frontend/dev-proxy.ts)。改动同时运行领取页、签发对话框和代理测试。
- 玩家反馈由 [CheckResult](frontend/src/features/player-check/CheckResult.tsx)生成。[服主侧读取](frontend/src/features/client-pack/playerFeedback.ts)只采用当前 ClientPlan 的详情。64 位清单号可完整对照，旧版 12 位只作前缀提示。禁止在摘要中加入文件名、路径、令牌或用户输入。摘要不代表玩家身份或真实安装状态，不能触发安装、删除、联网或自动发信。离线页仅允许 [保存摘要](frontend/src/features/player-check/summaryFile.ts)当次创建的 TXT 下载链接通过，保留其他导航限制。修改协议时同步验证新旧输入和客户端包中嵌入的独立 HTML。
- [新旧清单对照](docs/CLIENT_PACK.md#找出旧包留下的模组)通过 [verify.ts](frontend/src/features/client-pack/verify.ts) 的 `checkPlayerMods` 按大小和 SHA-512 一次核对，当前清单优先。旧包提示按 `extras` 数组位置关联，文件名可能重复。保持共享摘要分类兼容，禁止写入旧清单编号、本机名称和路径。
- [公开发行](https://github.com/JuuWaii/mc_servers_tools/releases/latest)提供两个独立的 HTML。将两种架构 DMG 内的 `frontend/dist/BlockIsle-Check.html` 和 `BlockIsle-Mods.html` 分别与本地生产构建比对。每个工具的文件必须逐字节一致，直接提取到发行附件，在说明中单列各自的 SHA-256。旧版更新器依赖 `SHA256SUMS` 中的两行 DMG 摘要。核对页保持 `connect-src 'none'`，只有下载页允许访问固定的 Modrinth 文件来源。
- [模组核对页](frontend/src/features/player-check/PlayerCheckPage.tsx)使用 `/app/#check-pack`，只接收用户选中的文件。不要导入控制台或登录代码。[离线构建](frontend/scripts/build-offline-player.mjs)在 `npm run build --prefix frontend` 内生成 `frontend/dist/BlockIsle-Check.html`，内嵌资源和脚本哈希，禁用外联。修改后校验 `node --test tests/release/offline-player.test.mjs backend/tests/static-encoding.test.js`，并断网验证实际下载的文件。
- [客户端包](backend/runtime/client-pack) 使用只读检查、来源验证与条件下载。修改导出时同时覆盖服务端专用模组、加载器版本、变更冲突、权限撤销、浏览器下载与 AppKit 保存。旧包在浏览器内存中校验，不能添加文件上传、远程解析、沿用旧包 URL 下载或解压执行的路径。详见[客户端说明](docs/CLIENT_PACK.md)。
- 界面使用「方屿 BlockIsle」。保留 `MC001` 数据路径、环境变量、旧会话协议、旧版本识别和应用标识。图标源文件为 [draw-icon.swift](desktop/shell/draw-icon.swift)。测试名含历史版本号时先确认其用途。
- [实例 JAR 架构检查](backend/components/mac-audit.mjs)由本机管理员按需触发。与 Java 共用 [Mach-O 文件头解析](backend/runtime/mac-binary.js)，复用受限组件工作线程，只读一层内嵌 JAR。不可执行二进制或反射加载类。文件名仅限本机接口，前端也要校验统计和标签。运行 `node --test backend/tests/mac-audit.test.js backend/tests/mac-java-native.test.js` 和 `frontend` 内的 `npm test -- src/features/components/MacResult.test.tsx`。
- [原生组件检查](desktop/shell/native-components.mjs) 遍历所有打包文件。更换依赖后请用 [安装包验证脚本](tests/release/verify-native-package.mjs) 检查两种架构。Apple 芯片上不要用 Intel 版 Node 或 Java 运行测试。跨架构静态检查无法代替目标机器上的执行测试。
- [安装助手](desktop/shell/UpdatePanel.swift)和常规更新共用同一条发行校验与传输路径。[启动前检查](desktop/shell/MC001Shell.swift)先于实例目录锁、后台连接和 WebView。禁止在安装助手中启动服务器或主动查询更新。区分 `MacChip.executable` 与 `MacChip.detected`，按 [Apple 的 Rosetta 判定方式](https://developer.apple.com/documentation/apple-silicon/about-the-rosetta-translation-environment)选择宿主所需的包。识别失败时只引导手动核对。正常启动仍须核对运行组件摘要及文件身份，测试模式保留独立的失败退出码。
- 桌面端手动更新使用 [ReleaseUpdate.swift](desktop/shell/ReleaseUpdate.swift) 与 [UpdatePanel.swift](desktop/shell/UpdatePanel.swift)。仅查询固定仓库的最新正式版。保留架构、下载链接、版本、大小范围和摘要校验。REST 返回匿名配额耗尽时，根据 GitHub 的[发行文件链接规则](https://docs.github.com/en/repositories/releasing-projects-on-github/linking-to-releases)读取 `SHA256SUMS`。该文件需包含两个架构的同版本 DMG、64 位小写十六进制摘要、双空格和 LF 换行。仓库迁移时同步检查固定仓库编号与域名。用 `node --test tests/release/update.test.mjs` 验证，联网探测独立运行。
- [安装包传输](desktop/shell/InstallerDownload.swift)和[界面状态](desktop/shell/InstallerTransfer.swift)仅由原生更新窗口触发，使用独立会话。保留固定资产地址、显式重定向校验、隔离标记、断点与文件身份校验、排他写入、提交前的流式与磁盘 SHA-256 校验。正常退出要同时等待存档传输收尾和安装包断点保存。运行 `node --test tests/release/installer-*.test.mjs`。勿自动安装、挂载镜像或把远端签名链接写入日志。
- 更新窗口里的双路下载仅本次窗口显式开启。默认单路。仅在已知大小、剩余至少 8 MiB、已核验的发行附件地址上才允许两条相邻的有界请求。不限速时每段 4 MiB，末段按实际余量。后段必须匹配强 ETag、If-Range、Content-Range 和长度，提前收到的后段数据不得独立写盘或计入进度。取消、降回单路或显示可重试之前需等关联请求收尾。分段传输中断后使用已写入的连续前缀，重连沿用同一操作的预算。限流、服务端拒绝和校验失败不触发自动重连。
- 安装包限速由当前更新窗口显式选择。1、2、4、8 MiB/s 对应 1、1、2、4 MiB 的有界请求。两路共用一次调度，不累积空闲额度。单路限速也使用分段，文件大小缺失、来源忽略 Range 或缺少可用标识时停止。等待发出下一段时仍可取消并保存断点。`InstallerReading.estimate` 以当前连接开始时的连续写入量和接收量为基准，结合近几秒的速度与上限计算。重连时重新建立基准。
- 安装包在不限速的双路模式下，如果第一个分段中断，且第二段已收齐并成功结束，`InstallerDownloadState` 最多暂存这一段。重连须重新检查来源路径、强 ETag 和总长，精确请求缺口，收到匹配的 206 并成功结束后才能顺序写入暂存段。完整 200 响应清空暂存。尾段仍有数据时多用一次请求，不增加并发或重试次数。测试入口为 `retained-segment` 和 `retained-end`。
- 1.10.0 起，手动暂停的磁盘断点仍只含连续前缀。`InstallerTransfer` 仅在同一窗口、同一文件、双路不限速下交接一个 `PauseBuffer`。恢复前重新计算前缀摘要，匹配已关闭的断点记录、目录、inode、版本摘要、来源、总长及强 ETag。关窗、退出、清除或换模式开始下载时解绑。等待取消的旧任务不能把后段传给新窗口。`reportCarry` 单独报告上次暂存量，估算剩余接收量时只扣一次。1.36.0 起，只有两次自动重连都用尽后仍收到可重试的传输中断，才可将完整后段交给手动「重试」。HTTP 拒绝（包括 503）、内容或磁盘错误不能仅凭 `.network` 判断保留资格。回归入口为 `pause-buffer`、`exhausted-buffer` 和 `InstallerTransferTests.swift`。
- 原生 DMG 的 `reportTraffic` 从一次手动开始、继续或重试算起，只累计通过响应头检查后接收的正文。自动重连保留累计数，重收部分计入。后段缓冲量是累计数的子集，上限 4 MiB。断点前缀和缓冲转写不得计入接收速度。`progress` 只报告连续写入量，重连以实际保留的断点为准。两组读数都不能代替最终文件校验。
- 开发或发布用的测试资料应位于独立临时目录。浏览器联测可运行 `node tests/ui/blockisle-navigation.mjs /含有playwright-core的工程目录`，需要本机 Chrome 或配置 `MC001_TEST_CHROME`。脚本使用一次性后台和会话。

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

## 世界备份和清理

- [存档操作](docs/BACKUPS.md)与[接口契约](docs/API.md#自动备份清理)使用同一组世界、实例和会话标识。只在 `scheduledCleanup` 开启时显示新入口。定时计划试算只读，执行必须使用已确认的完整清单。清单失效或回执不全时只允许重新核对。
- [Mac 存档导出](desktop/shell/MC001Shell.swift)仅为世界备份使用匿名临时文件和可重连的数据任务。主动暂停会取消当前 HTTP 请求并释放后台快照锁，临时文件只在原窗口的本次保存中保留。继续与自动重连共用前缀检查，手动继续不改变自动重试次数。重连前重新核对同一页面、会话、后台 PID、启动时间、锁和随机标识。按连续压缩前缀恢复，校验 gzip 结束标记与 CRC，限制解压量，禁止在连接提前关闭时提交半份归档。客户端包仍校验强 ETag、声明长度和文件摘要。回归见 [Swift 传输与取消](desktop/shell/archive-progress.test.mjs)。
- [浏览器备份续传](frontend/src/features/archive/backup-resume.ts)只在 WebCrypto 可用、服务端明确支持并且已经收到正文后，对意外断流尝试两次。核对[请求头与前缀协议](docs/API.md#备份续传)和[响应校验](frontend/src/api/backup-response.ts)。不可把完整 200 响应附加到半成品，勿缓存归档。支持 `DecompressionStream` 时检查 gzip 校验码，限制解压量并即时丢弃解压内容。压缩参数或时间戳变化会影响前缀重现。手动暂停只对支持摘要、流式解压和续传的连接开放。先取消当前响应，等已接收的数据处理完才允许继续。继续时在同一次保存内重新校验压缩前缀，保留原解压器、文件写入目标和自动重连预算。取消、离开或失败时中止写入。测试见 [HTTP](tests/storage/integration/archive-transfer.test.mjs) 和 [浏览器](frontend/src/features/archive/backup-resume.test.ts)。
- [导出备份](frontend/src/features/archive/backup-export.ts)以 `AbortSignal` 串联请求、流和文件写入。用户手势内选位置，提交前复查空目标，取消时中止写入。普通浏览器下载要先收完归档，只有明确操作才从保存失败改用普通下载。[HTTP 端](backend/storage/archive.js)逐文件核对清单并在线压缩，缺少长度时以已接收字节为准，勿用 `totalBytes` 推算进度。流式复制用独占创建的文件和 `pipeline`，目标已存在时禁止误删。
- Mac 通过原有 `saveBackupArchive`、`saveClientPack` 和 `saveClientKit` 保存。进度与取消属于本机窗口，文件路径不进页面。接收或复制时可取消，独占提交后须保留实际结果。用[原生回环测试](desktop/shell/archive-progress.test.mjs)、[中断回归](tests/storage/integration/archive-transfer.test.mjs)和[浏览器测试](frontend/src/features/archive/backup-export.test.tsx)覆盖。完成交互验收时要区分自动化选择、实际磁盘写入和人工操作系统面板。
- [清理后端](backend/storage/scheduled-cleanup.js)与调度器共用评估逻辑，范围是指定世界的可用自动备份。保持会话权限复查、存储互斥、单次令牌、每份删除保护和异常回执。禁止降级到通用 `retention/apply`。测试使用 [HTTP 隔离用例](tests/storage/integration/scheduled-cleanup.test.mjs) 和 [清理对话框测试](frontend/src/features/archive/ScheduledCleanupDialog.test.tsx)。
- [浏览器接收速度](frontend/src/features/archive/BackupRate.tsx)使用玩家工具的采样逻辑，计时器只随当前接收行挂载。Mac 在 `observeProgress` 采样，别在每次数据回调里刷新 UI。暂停、重连、核对和写盘都要丢弃上一段速率。仅在明确知道压缩后总长时提供预计时间。
- [归档下载](backend/storage/archive.js)使用固定快照时间戳和流式校验。单个文件不超过 64 KiB 时读到预期尾部后再检查一次 EOF，等待归档写入回调再读取下一个文件。更大文件仍走流式管道。两条路径都要核对文件身份、字节数和 SHA-256。
- 测试重复导出、历史归档导入和恢复前保全时使用独立数据根。完整克隆可运行 `node tests/storage/archive-bench.mjs small`，与 `f4bf41fa3c52` 对照首次导出和续传。可选 `many`、`mixed`、`32`、`64` 或 `96`。基准会校验完整归档和剩余部分的字节数与摘要。冷启动指新进程，系统文件缓存可能仍在。测试使用合成世界和内存接收端，耗时不含真实网络。

## 从 MC-001 升级

先阅读[停服、离线备份与退回](docs/USER_GUIDE.md#从旧版升级或退回)。用独立临时目录运行测试，每套服务独占数据根和端口。不要移除仍在使用的数据库、锁、令牌或世界目录。Mac 的「退出界面」会保留后台，`GET /api/v1/meta` 反映当前后台版本。若版本不同，先在原控制台完整停服，再切换应用。

macOS 壳新建托管后台时在 Node 入口脚本前传入 `--max-semi-space-size=4 --optimize-for-size`。V8 的单个新生代半空间上限为 4 MiB，并优先降低内存占用。进程总内存随负载变化，密集日志等场景可能消耗更多 CPU。接续已有后台及直接运行 CLI 时维持原设置。Minecraft 的 JVM 堆大小仍由实例内存设置控制。

- 按 `backend/core/config.js`、`backend/package.json` 和锁文件核对版本。桌面构建号由 [bundle-version.mjs](desktop/shell/bundle-version.mjs) 生成。旧后台接续测试使用 `node desktop/shell/attachment-smoke.mjs NEW.app OLD_RESOURCES_OR_CHECKOUT`，传入同一旧版本的后端和已构建前端目录所在的上级目录。
- 先在旧版创建合成实例和备份，停服并退出后台后复制完整测试目录。用新版打开原路径，验证 0034 克隆记录、0035 世界恢复记录、0036 名称修订、0037 下载记录和 0038 核心来源核验迁移，核对实例 ID、目录、绑定、备份和权限。模拟退回需先停新版，另存升级后数据，将升级前的完整副本还原到原路径，再开匹配的旧版。
- 配置草稿位于前端当前会话内存，按实例和文件区分。切换会话、刷新或删除实例后检查隔离。并发测试应验证旧 `If-Match` 被拒绝及原文件中的敏感值、注释和换行保持不变。

## 选择验证范围

```sh
npm test --prefix frontend
npm run build --prefix frontend
sh tests/run-portable.sh
```

便携套件包含 Node 和 Python 用例。需要特定 JDK 或真实游戏工件的场景单独运行。完整后端套件使用 `npm test --prefix backend`。在 macOS 上，将 Temurin 17、21 分别解压到 `.local/managed-jdks/temurin-17` 和 `.local/managed-jdks/temurin-21`，每处包含 `Contents/Home/bin/java`。将官方 arm64 的 17.0.21+9 和 21.0.13+9 原始归档放入 `.local/managed-jdks/downloads/`。精确文件名与摘要见[安装器测试](backend/tests/installer.test.js)。

[隔离验收](tests/acceptance)含真实服务端和桌面包相关用例。停服导入和核心准备可使用经校验的 Vanilla 1.20.4 和 Paper 1.20.4 build 499。真实开服须在隔离实例上确认 EULA。报告验证结果时说明所测提交、架构、失败或跳过的用例。

### 使用本地应用做串行验收

需要已授权的隔离开服环境。在与应用同一提交的干净检出中准备测试工件，把 `APP` 指向该架构的 `BlockIsle.app` 或 `BlockIsle-Intel.app` 绝对路径，保留相邻的 `.manifest.release.json`。每个架构单独执行，避免不同进程争用固定测试端口。

```sh
MC001_PACKAGE_APP="$APP" MC001_MANAGED_MIGRATION_TEST_APP="$APP" \
  "$APP/Contents/Resources/runtime/node" --test --test-concurrency=1 tests/acceptance/*.test.mjs
git status --short
```

使用包内 Node。进程门禁、受管迁移和隔离 EULA 用例会使用指定包的后端，其余用例按各自入口读取源码或夹具。记录测试总数、跳过原因和对应架构。缺少真实工件的跳过项不能算实服通过。

[Paper 到 Purpur 试服](tests/acceptance/round103-real-purpur-trial.mjs)使用本地 Paper 1.21.4 build 232、Purpur 1.21.4 build 2416 和 Temurin 21。可预置 `.local/acceptance/artifacts/vanilla-1.21.4/server.jar`，脚本先校验 SHA-256 再注入临时目录。缺失时启动器可能自行联网。试服证明写入 `tests/acceptance/evidence/round104-real-purpur-attestation.json`，Git 仅忽略这一份生成文件。用全新检出防止覆盖以往结果。

另有两份按需运行的联网脚本，均需明确的隔离测试 EULA 授权。[受管加载器](tests/acceptance/managed-loader-live.mjs)默认使用 Java 25 测试 Minecraft 26.3 上的 Forge 66.1.8、NeoForge 26.3.0.109，逐项检查手动保存、重启时的旧进程保存确认、新进程就绪和监听、最终正常停服及端口释放。离线回归可运行 `node --test --test-concurrency=1 backend/tests/{save-confirmation,process-stop,log,scheduler}.test.js`。[Fabric 整合包](tests/acceptance/online-fabric-pack.mjs)使用固定摘要的 Java 21、Server Optimization 1.21.4-1.1（Modrinth 版本 `SiWz904n`）和 Fabric Loader 0.16.10。它们通过临时后台的桌面通道确认测试协议，不接受已有实例目录。

在隔离环境运行上述 Fabric 脚本时，设置 `MC001_FABRIC_TEST_PREPARE=1` 可先从方屿预下载原版包。设置 `MC001_FABRIC_TEST_FAILURE=1` 可验证异常退出排查。脚本首次正常停服后，加入只含 `fabric.mod.json` 的临时 JAR，声明一项不存在的强依赖。脚本对比原包、加入测试模组后和移除后的三次依赖检查，再核对真实加载器报错、实例详情与定位行，确认正常保存后旧提示消失。两个选项同时开启时，还会在该临时实例进入维护后模拟一个 65,537 字节的遗留文件，复测重新准备、真实 JVM 重启和停服后原文件身份、属性与内容不变。接口隔离、截断与异常日志判别可单独运行 `node --test backend/tests/{exit-diagnosis,exit-triage}.test.js`。

[受管安装预取](docs/MANAGED_LOADERS.md)的联网脚本默认从空目录开始。一次选择一个加载器，运行前把 `JAVA25`、`JAVA21` 和 `JAVA17` 分别设为对应测试 JDK 的 `bin/java` 绝对路径。仅在已获授权同意测试 EULA 的隔离环境使用以下命令。

```sh
MC001_LOADER_TEST_APP="$APP" MC001_LOADER_SOURCES=neoforge \
  "$APP/Contents/Resources/runtime/node" tests/acceptance/managed-loader-live.mjs \
  --authorized-loader-test-eula "$JAVA25" "$JAVA17"
```

测试其他构建时，请同时切换加载器、游戏版本和 Java。参数中的两个可执行文件依次为正确、错误主版本，用于验证绑定拒绝路径。以下命令同样只用于已授权的隔离环境。

```sh
MC001_LOADER_TEST_APP="$APP" MC001_LOADER_SOURCES=forge \
  MC001_LOADER_GAME_VERSION=1.20.1 MC001_LOADER_REPEAT=1 \
  "$APP/Contents/Resources/runtime/node" tests/acceptance/managed-loader-live.mjs \
  --authorized-loader-test-eula "$JAVA17" "$JAVA21"

MC001_LOADER_TEST_APP="$APP" MC001_LOADER_SOURCES=neoforge \
  MC001_LOADER_GAME_VERSION=1.21.1 MC001_LOADER_REPEAT=1 \
  "$APP/Contents/Resources/runtime/node" tests/acceptance/managed-loader-live.mjs \
  --authorized-loader-test-eula "$JAVA21" "$JAVA17"
```

上述两项还会复核版本映射并验证修改后无法启动。第二个实例应复用已核验的外置依赖，文件副本应互相独立。核对[版本、摘要与来源](docs/MANAGED_LOADERS.md)和[保存回执](backend/runtime/save-confirmation.js)。测试本地构建时需要配套的 release 清单。对于已独立核验的 DMG，`MC001_LOADER_INSTALLER_PROOF` 可指向验收记录，脚本会比对版本、架构、提交、原生 Node 测试和内嵌清单摘要。

在上述命令前追加环境变量 `MC001_LOADER_CLONE=1` 可启用[新世界克隆测试](tests/acceptance/managed-loader-clone.mjs)。同时设置 `MC001_LOADER_CLONE_UI` 为装有 playwright-core 的项目目录，脚本会用本机 Chrome [模拟丢失响应并刷新找回原任务](tests/ui/loader-clone.mjs)。如需截图，将 `MC001_LOADER_CLONE_EVIDENCE` 指向父目录存在的新目录。四种构建分别运行，每次使用独立目录。核对 `clone` 中的新凭证、不同端口、独立文件、原服未改动、单独确认 EULA 和信任、首启、保存及停服。完整范围见[克隆文档](docs/INSTANCE_CLONE.md)。

测试 26.3 时也可将 `MC001_LOADER_SOURCES` 换为 `forge`。设 `MC001_LOADER_WARM_CACHE=1` 会先通过核心库 API 获取并验证相同原版文件，随后检查安装阶段是否复用。输出中的 `prefetch` 记录各阶段、观察到的峰值连接数和字节数，以及安装器执行前后文件标识、时间戳与摘要是否保持一致。瞬时阶段可能落在两个采样点之间。

设 `MC001_LOADER_REPEAT=1` 可在同一测试数据目录新建第二个实例，重新安装相同构建。`libraries` 给出首次与第二次安装耗时、受管文件数、外部缓存复用数。脚本比较两份输出的 SHA-256 和文件标识，并确认重复安装没有改写缓存或共用可写副本。

## Fabric 原版包预下载

- 入口位于 `frontend/src/features/instances/FabricServer.tsx`。检查 `fabricServerPrepare`、操作权限、停服状态及安装凭据，操作前重新确认。旧后台省略入口。
- `backend/sources/fabric-server.mjs` 校验官方启动器、本地目录和 Mojang 版本文件。只发布核验无误的独立副本。下载不占用实例写锁，就位前在锁内复核快照。不能替换冲突文件、临时文件或用户链接。
- 任务 `core.fabric.prepare` 走已有下载队列与实例作用域，应用重启会结束旧任务。重新检查，确认后才可使用仍有效的分段。预下载独立于 EULA、Java、启动和启动器信任。
- 概览与启动确认框共用 `useFabricPreparation`。仅用户主动检查才请求元数据。相同凭据只轮询一个任务，跨实例和更换核心后应丢弃旧响应。提交结果未知时，先查原任务并重新检查，禁止自动重试写入。
- `fabric-download-timeout` 只用于本轮 Fabric 主线程启动失败，要求原版服务端下载调用链与超时线索同时出现。维护入口仍需 `repairRevision` 和人工确认。不可因诊断放宽启动、停服维护或文件检查。
- 后端用 `node --test backend/tests/fabric-server.test.js backend/tests/exit-diagnosis.test.js`，前端在 `frontend` 下运行 `npm run test -- FabricServer FabricLaunch ExitAdvice`。接口和限制见 [API](docs/API.md#fabric-原版服务端预下载)。

## 玩家下载工具

- [为新实例组包](docs/CLIENT_PACK.md#为新实例组包)仅由玩家在核对后选择。[ChooseMods](frontend/src/features/player-download/ChooseMods.tsx) 按项目暂存第一个准确匹配的 `File`，不按文件名推断。只向当前批次传入勾选的文件，交给 [engine](frontend/src/features/player-download/engine.ts) 再做一次大小和 SHA-512 校验。`startBatch` 的本机输入为空数组时也要等待联网确认，传 `undefined` 才会进入下载流程。文件引用不能进入进度文件、共享摘要或 URL。
- [玩家下载页](frontend/src/features/player-download/DownloadPage.tsx)由 `frontend/src/player-download.tsx` 单独启动。构建脚本的 `--mods` 模式输出 `frontend/dist/BlockIsle-Mods.html`。只在用户明确选择时放进五文件玩家套件。保持默认四文件套件的内容和离线核对页的网络限制。
- `/app/BlockIsle-Mods.html` 在独立的沙箱中运行，脚本和样式由内容哈希固定。文件版本也要能从本地打开。先在浏览器校验清单，用户明确选择下载后才访问 Modrinth CDN，省略凭据，拒绝重定向。下载器不调用控制台 API，不保存文件夹权限。
- `/app/#get-pack` 通过 [固定入口](frontend/src/features/pack-receive/ReceiveLink.tsx)打开[单独构建的领取页](frontend/src/player-receive.tsx)。只有 `/app/player-receive.html` 需要 `frame-src` 中的 `blob:`，供 WebKit 保存嵌入工具生成的 ZIP。不要改动控制台策略。领取 POST 保留同源限制和固定根地址来源，以免 WebKit 把请求来源序列化为 `null`。
- [领取结果页](frontend/src/features/pack-receive/ClaimTools.tsx)只在用户点选后打开精确路径 `/app/player-mods.html`，静态响应使用同一份 HTML。该路径允许同源嵌入，沙箱只允许运行脚本和保存下载，不加 `allow-same-origin`。子页向固定父源转交 `MessagePort`。父页核对消息来源窗口、隔离源和协议标识后，只走这条通道传文件名和字节。[子页](frontend/src/features/player-download/ClaimedPlayer.tsx)须重新校验清单，只回传固定状态。不得使用通配目标、传递领取码、复用登录信息或自动联网下载。保留失败后返回本页重新保存的路径。
- [预先核对模组 ZIP](frontend/src/features/player-download/matchArchives.ts)接受原始模组 ZIP 共 1 至 8 份，全部未压缩内容总计最多 1 GiB，单个模组最多 128 MiB。先校验所有目录，再逐项对照项目、版本、大小、CRC 和清单 SHA-512。仅保存匹配切片的本机引用，禁止把文件名或读取权限写到进度文件。重新组包时再次校验内容。失败或取消不得提交部分匹配，核对本身不得授权联网。按批补齐的 256 MiB 单次读取上限仍然适用。
- [连续下载](frontend/src/features/player-download/sequence.ts)须由玩家明确选择并开始。先按完整清单校验，再顺序创建单批下载。为新实例组包时，启动前固定已匹配文件与项目的对应关系。每批先按清单重新校验，本地文件变化时暂停，禁止自动扩大已授权联网范围。全本地允许在限流期间执行。写入过程中请求暂停时，等本批暂存完成，暂停期间禁止发起下一批请求。连接上限每批沿用，每次开始或手动继续跨批共享最多 4 次自动重试。只向 ZIP 追加已验证文件。暂停保留当前页的批次与暂存数据，源限流等待期间允许提前保存，禁止自动恢复。浏览器保存限制 128 MiB，选新文件串行写入限制 1 GiB。写入失败只允许导出当前批次还保留的已验证文件，禁止把暂存内容当作已保存。连续下载有未完成的有效片段时，允许在暂停期间导出当前批次的 `.biresume`。写原计划和本批数据，严禁夹带此前 ZIP 里的字节、本地路径或连接偏好。导出与继续、提前结束互斥，失败后保留原暂存内容。逐批模式和进度文件不能自动切换到连续模式。
- [恢复到一个 ZIP](frontend/src/features/player-download/ResumeArchive.tsx)只接受刚从进度文件恢复、尚未操作过的批次。用户必须另行选齐此前各批的本机 ZIP 并明确开始合并。禁止补发此前各批的 GET。切换时释放旧批次，按序复核本地切片，到达原批次后再读同一文件，验证原清单、进度表 SHA-256、各段摘要、批次位置、完整选择和已收到的字节数。进度表的摘要用于发现变化，文件最终仍以清单 SHA-512 为准。只有本批未完成项和后续选择可以联网。
- [合并各批 ZIP](docs/CLIENT_PACK.md#合并各批-zip)从当前勾选或已保存的多批列表进入。[prepareMerge](frontend/src/features/player-download/merge.ts) 限 2 至 8 份方屿原始模组 ZIP，逐份目录核对，按所选清单顺序逐个校验 CRC 和 SHA-512。每个 JAR 及每份输入最多 128 MiB，串行输出合计最多 1 GiB。校验后的私有字节写给 [storedZip](frontend/src/features/player-download/zip.ts)，禁止直接拼接输入压缩包、联网补齐或执行 JAR。
- [saveMerge](frontend/src/features/player-download/mergeSave.ts) 只经用户点击保存。托管页面的沙箱可能暴露不可用的选择器，保持隔离，限制普通下载的模组总量为 128 MiB。直接写入要求独立安全上下文和新空文件，提交前重查目标，出错中止。选择器取消后禁止静默下载。覆盖 [合并测试](frontend/src/features/player-download/merge.test.ts) 和 [页面交互](frontend/src/features/player-download/DownloadPage.test.tsx)。
- [旧模组 ZIP](frontend/src/features/player-download/localArchive.ts)通过 `DownloadBatch.addLocal(files, signal, reportArchive?)` 处理，和服主导出的玩家套件分开。只支持 [jarZip](frontend/src/features/player-download/zip.ts) 保存的无压缩布局。可单独选择 1 至 8 份原始 ZIP。单份最多 512 个 JAR，单个 JAR 不超过 128 MiB。复用时允许选择合并过的 ZIP，所有 ZIP 内的模组合计不超过 1 GiB，逐份递减剩余额度。文件名不决定额度。合并操作本身的每份输入仍限 128 MiB。多份 ZIP 用从 1 开始的序号报告当前份数，候选正文累计读取上限为 256 MiB，本批保留上限仍为 128 MiB。先按结构核对目录及本地头，再按项目、版本和大小筛选，逐个读取候选正文，核对 CRC 和本次清单的 SHA-512。先匹配的文件跳过后续副本，仍需检查每份 ZIP 的目录。全部完成后一次提交匹配项，取消、读取失败、CRC 错误或结构异常时保留原批次。结果中的 `archive` 标记区分 ZIP 来源，多选时额外返回 `archives` 份数，新增和跳过数按 JAR 统计。
- [当前批次](frontend/src/features/player-download/session.ts)只在内存中保留上次成功核对的 ZIP 文件引用。已保存本批全部模组后，用户可主动选择在下一批复用这组文件。仍须走完整的 `addLocal` 校验，禁止自动联网。核对散装 JAR、取消或读取失败时保留上次成功的选择。离开时释放引用，进度文件不得记录 ZIP、文件名或路径。
- [本机补齐](frontend/src/features/player-download/engine.ts)由用户明确选择 JAR 触发。`DownloadBatch.addLocal` 与联网传输共用互斥锁，最多 512 个选择，候选读取合计上限 256 MiB，批次仍限 128 MiB。先核对大小和 SHA-512，计算 ZIP 条目所需的 CRC。全部读取成功后一次性提交匹配项。不得使用本机文件名决定 ZIP 路径、增加 `transferredBytes`、重置限流期限或自动触发下载。`local` 标记只在当前会话显示。进度文件沿用既有格式，恢复时重新验证。覆盖无网络打包、取消、拖放、重名、部分补齐、保存进度及 429 期间继续核对。
- [玩家下载会话](frontend/src/features/player-download/session.ts)将「从头下载未完成项」作为一次显式的 `full` 操作传入下载批次。默认 `resume`。前者仅下载未通过校验项，不发 Range，不自动重连，不改变下次的设置。每项收到符合约束的 200 正文首块后才能替换旧断点。等待响应期间取消、空响应、错误状态和非预期 206 都需保留旧断点。两种模式遵守同一限流倒计时以及长度和 SHA-512 校验，成功的本地文件也应跳过。
- `DownloadBatch.prioritize(project)` 只在本次运行中移动尚未分配的请求。读 `DownloadProgress.nextProject` 标识队首。不要根据展示顺序猜测下个文件，也不要在进度回调里调整队列。已分配、失败和等待自动续传的文件不可手动置顶。
- 玩家下载页的 `largeFirst` 默认关闭。启用后，`engine.ts` 仅在并行且待取文件超过连接数时，按剩余字节降序排列本轮待取队列。同大小沿用清单顺序，强制从头下载按完整大小计算。已验证文件不请求。`willReorderDownloads` 使用开跑前的快照，调整并行数不重排。列表、断点和 ZIP 继续沿用清单顺序。见[大文件优先](docs/CLIENT_PACK.md#先下载较大的模组)。
- [玩家下载引擎](frontend/src/features/player-download/engine.ts)只为自身网络计时器触发的失败项标注 `timeout`，区分等待响应与接收停滞。普通等待为 30 秒和 60 秒。仅在用户点「延长等待并重试」时为本次剩余项提供 `extendedWait: true`，改为 90 秒和 120 秒。保持校验时限、并发上限、重试预算和限流规则。选项不落盘，暂停后恢复默认值。普通 Range 被忽略而返回完整 200 时，保留旧断点直至写入第一块有效正文。
- 玩家下载中的自动续传默认关闭，仅限确认已接收正文且可续传的网络中断。每次手动运行最多 4 次自动重连，每文件至多一次。等候 2 秒期间不占下载位置，取消和暂停均中止定时器。不因 HTTP 错误触发自动重试。对经过来源核对的 429 或 503，本轮停止派发新请求并撤销待重试项，允许在途文件完成。浏览器可读取有效的 [Retry-After](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Retry-After) 时，[玩家页](frontend/src/features/player-download/sourceWait.ts)在本页保留最长截止时间，阻止立即重试、切换下一批和返回选择后开始下载。到期不自动联网。跨域读取受 [Access-Control-Expose-Headers](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Access-Control-Expose-Headers) 限制。设置不写入进度文件。
- [玩家大文件双路](frontend/src/features/player-download/dual.ts)只在明确选择 `dual`、文件至少 4 MiB，且首次下载或前后两段都有缺口时借一个空闲连接。两段共享当前 1、2 或 4 条连接上限。先验证第一段的 206、可见强 ETag、准确的 Content-Range，再发第二个单范围请求。只有首个请求返回 200 才能当场改为单路。双路的 416 或分段响应头不匹配走 `RangeRejected`，清空未验证数据，将当前文件标为 `singleOnly` 并等待手动重试。这个标记不写入进度文件。不要把 429、503、超时、摘要失败或普通续传错误归入该分支。两段要有同一强标识，最后仍按清单算 SHA-512。1.12.0 起，恢复双段进度时先核对缺口响应的强 ETag 或其保存的摘要，才可并发请求后段缺少的部分。两段沿用原分界，共用一块内存，CRC 始终按文件顺序更新。只有一段未完成、连接已满或自动重试时按顺序续传。判定自动重试必须有本次新收到的正文。见[分段与断点测试](frontend/src/features/player-download/dual.test.ts)。
- [下载逻辑](frontend/src/features/player-download/engine.ts)允许通过 `setConnections` 在当前批次运行中调整并发文件数，支持 1、2 或 4，默认 2。提高时立即补足待下载文件，降低时不撤回在途请求，校验中的文件占用名额。不得通过调节并发改变重试授权。见[调度测试](frontend/src/features/player-download/engineLanes.test.ts)。单批 128 MiB，流式限长。SHA-512 通过的文件才能参与打包。续传只复用非空且未满的片段。ETag 可见时只接受强校验值，手动继续或已明确开启的自动续传发起单个 [Range 请求](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Range)。206 必须核对完整 [Content-Range](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Range)、可见的长度和稳定的 ETag 状态（两次都不可见或同一强 ETag）。200 会复用缓冲区从零开始接收。禁止把未校验的片段放入可安装的 ZIP。速度使用 `transferredBytes` 的差值，进度使用有效的 `receivedBytes`。测试覆盖取消、重试、部分保存、清单变化、批次边界和请求策略。发布时从已核验的 DMG 提取独立 HTML，核对两种架构内容一致，发行说明列出 HTML 的 SHA-256。旧版更新器读取的 `SHA256SUMS` 保持两行 DMG 校验值。
- [进度文件](frontend/src/features/player-download/checkpoint.ts)以 `.biresume` 为扩展名。默认分批下只有非连续的前后两段才写 v2，连续数据仍读写 v1。较小目标改变分批结果时才写 v3。批次字段高两位表示目标大小，1、2、3 分别对应 64、32、8 MiB，低 14 位仍为从零开始的下标。按原清单与所选项目重新计算，等价分组只接受最大目标对应的编码，严禁从进度文件指定任意分组或突破 128 MiB 硬上限。v3 的正文和标记沿用 v2。v2 的记录长度不变。标记最低位表示有 ETag 摘要，其余位存储从文件中点起已保留的字节数。正文紧接存放前段和后段，表和片段分别校验。严格限制中点、长度和强标识，最终仍用原清单验证整份文件。只在玩家确认后保存至本机，绑定原清单的完整 `versionId`。载入时按原清单重建批次，核对表、片段和完整文件的摘要。还原后保持暂停，需玩家手动继续。进度文件没有签名，只使用自己的副本。不得从中解析下载地址、文件名、凭据、原始 ETag 或可执行指令。不得使用持久化浏览器存储。回归测试要覆盖跨页面与跨版本、损坏、取消、强 ETag 变化、退回完整响应和最终 ZIP 一致性。

## 玩家套件和迁移就绪

- [手工模组识别](docs/API.md#识别未登记的模组)与补充来源核对分开。[识别接口](backend/runtime/client-pack/discovery.js)按需加载，只向本机完整管理员开放。预览不联网，只有显式确认当前扫描结果才允许向 Modrinth 发送未登记模组的 SHA-512。不可在初始化、重试、分享、下载或普通 GET 时隐式调用。前端 [DiscoverMods](frontend/src/features/client-pack/DiscoverMods.tsx) 先展示范围，再让用户确认、填入公开编号、核对清单。勿记录挑战值、文件摘要或上游错误原文。按 `action` 区分本机预览与联网查询的等待时间。识别接口 `step=files` 的诊断不能当作搜索或下载计划错误。失败后丢弃一次性授权，禁止定时重发。[界面提示](frontend/src/features/client-pack/discoveryFeedback.ts)仅消费与当前动作匹配的结构化字段。每个 API 客户端单独保存各操作的解锁时间，不能共享预览或授权。离线覆盖见 [后端](backend/tests/client-pack-discovery.test.js)、[确认流程](frontend/src/features/client-pack/DiscoverMods.test.tsx) 和 [等待与过期](frontend/src/features/client-pack/DiscoveryFeedback.test.tsx)。
- 为手工 JAR 补充来源时，预览和下载走 `clientPackReference` 声明的 [三个 POST](docs/API.md#用公开版本编号核对手工模组)。`ReferenceVersions.tsx` 在本机解析方屿旧包或明确粘贴的版本编号。请求仅传去重后的 ID，版本页和 CDN 链接只用于提取编号。不要上传文件名、哈希或旧包。保留已有来源的约束、全量唯一匹配、依赖检查和导出时的 `If-Match`。不能将候选写回组件索引。仅同时具备 `clientPackReferenceShare` 和 `canManagePackShares` 的本机会话可在确认后提交 `pack-shares/reference`。沿用全部已核对编号和清单的 `versionId`，变更后重新确认。不要回退到普通签发接口。
- 玩家套件由 `backend/runtime/client-pack/kit.js` 写入。普通套件保持四项。只有 `clientPackKitMods=true` 且用户勾选附加页时，请求 `kit-mods` 或 `reference/kit-mods`。新套件在 `BlockIsle-Check.html` 后、`SHA256SUMS` 前加入 `BlockIsle-Mods.html` 并纳入校验。两页分别由 `backend/server/kit-checker.js` 检查对应的静态文件和 CSP。不得嵌入领取码、管理地址或实例数据。AppKit 的 `saveClientKit` 只接受固定选项 `downloadPage: "mods"` 和已核对的版本。领取码、原始客户端包和套件是三个不同的请求。保留下载前后的权限复核。
- 本地比较与玩家核对共用 `archive-reader.ts`。只读方屿原始四项或五项 ZIP（8 MiB）或单清单包（4 MiB）。校验结构、CRC 和摘要，不执行包内脚本。目录支持分批拖入和 `webkitdirectory`，最多 4,096 项、1,024 个顶层 JAR。不要保留相对路径、上传文件或把本机文件名与搜索词写进分享摘要。运行 `npm test -- player-check client-pack` 和 `tests/release/offline-player.test.mjs`。
- 前端在 `frontend/src/api/client-pack.ts` 校验 ZIP 的长度、类型、文件名和 SHA-256。桌面通过独立的 `saveClientKit` 消息进入系统保存窗口，拒绝路径参数和已有文件。使用 `backend/tests/player-kit.test.js`、前端 `client-kit` 与 `ClientPack` 测试，加上 `desktop/shell/backup-save-smoke.mjs` 验证。
- [迁移访问](backend/runtime/migration-access.js)启动时固定数据根。恢复、可用性检查和历史读取不加载迁移写入模块。首次命令先检查权限，等待导入后再次检查，所有请求共享同一组服务与实例锁。进程恢复后仍需核对端口占用。修改后运行 `node --test backend/tests/daemon-footprint.test.js backend/tests/panel-listener-production.test.js`。
- 试运行先识别 Minecraft 就绪，再检查正常退出。受管迁移还要求进程身份、端口释放、候选树校验及原租约有效。强制停止不能签发证据。修改后运行 `backend/tests/migration-trial-recorded-bridge.test.js`，再串行验证实际迁移与回滚。

## 下载验证

- [整合包小文件缓存](backend/sources/pack-cache.mjs) 默认关闭。沿用 [连接复用](backend/sources/loader-connections.mjs) 的来源边界。命中必须复核目标文件及摘要，独立复制到实例，继续执行授权和队列约束。`reusedBytes` 进入整包进度，不得进入网络速度。修改后运行 [缓存测试](tests/sources/node/pack-cache.test.mjs) 和 [下载中心测试](frontend/src/features/transfers/TransfersPage.test.tsx)，覆盖未启用、重启、损坏、暂停、清理和并发。

[批量续传界面](frontend/src/features/transfers/BatchResumeDialog.tsx)只编排既有逐项 API。阅读[核对和提交顺序](frontend/src/features/transfers/batchResume.ts)及[批量交互测试](frontend/src/features/transfers/BatchResumeDialog.test.tsx)。每次 1 至 6 项，最多两个核对请求并发。`recheckFailed` 仅应响应用户点击，重查暂时失败的 `plan`，复用原顺序并检查合并后的指纹。保留原有勾选，恢复项需手动勾选。限流时隐藏重查入口，撤权或过期时结束核对。见[请求调度测试](frontend/src/features/transfers/batchResume.test.ts)。Java 和核心库各自只允许一个活动任务。另一个库空闲时可先提交。同库后续任务要等前一项进入终态。回执不明确时停止，禁止靠重发探测。若用户离开页面，不再发出剩余提交。验证弹窗、收起进度、任务取消、会话切换和窄屏总量显示。

资源库断点仅在返回 `resumeKind` 时提供原地续传。先核对官方发布信息，再由用户确认。提交时重新核对会话、版本、传输键和断点状态。不能从标签重建安装参数，不能重放旧账号权限。需要回归「下载一部分 → 退出后台 → 查看断点 → 取消核对 → 再次核对并续传 → 整包校验」，同时验证过期、并发、旧版本、实例范围限制和官方文件摘要变化。

先运行离线回归。前端覆盖提交响应丢失、只重读原任务、错误归属和长下载。传输用例覆盖超时、断流、续传、取消、校验及暂存清理。真实 Adoptium 用例默认跳过。

```sh
node --test --test-concurrency=1 tests/ui/{library-download-watch,marketplace-watch}.test.mjs tests/sources/node/{core-library,http,retry,verified-transfer,import,marketplace}.test.mjs backend/tests/{java-provisioner,marketplace-recovery}.test.js
npm --prefix frontend test -- src/features/marketplace src/features/library/CoreLibraryPanel.test.tsx
node --test backend/tests/config.test.js tests/release/desktop-020.test.mjs desktop/shell/content-recovery.test.mjs
node --test --test-concurrency=1 desktop/shell/archive-progress.test.mjs tests/storage/integration/archive-transfer.test.mjs tests/storage/unit/copy.test.mjs
```

[传输策略](backend/sources/verified-transfer.mjs)只重连单个 GET。内置来源有预期摘要的文件与整合包内的受信文件共用 Java 的重连预算。单文件的自动重试预算最多覆盖 24 轮，分段时一轮可能发出多个请求。连续 3 轮未将可复用字节的最高记录增加至少 1 MiB 即停止。忽略 Range 的响应从零写入，重叠字节不增加预算。校验失败立即结束。显式 `retries` 限定首次以外的重试次数，自定义源外层下载保持为零。导入开始写入后仍受提交保护，重连不会重放创建实例或安装请求。

在获准联网的 Mac 上可用 `MC001_MARKETPLACE_TEST_APP="$APP" "$APP/Contents/Resources/runtime/node" tests/ui/marketplace-live.mjs` 验证实包市场。它用隔离 Chrome 与临时后台安装插件、模组和整合包，按原提交查询，同步核对弹窗、目标、文件哈希和清理。每项等待受理最多 30 秒，无进展 10 分钟或总时长 90 分钟时结束，任务明确失败则立即报告。不会启动游戏。

需要联网验证时，在 Mac 上先完成前端构建，准备 Chrome 和含 `playwright-core` 的独立项目，再运行下面的命令。脚本用临时数据根下载真实 Vanilla、Purpur 和 Java 17，检查全局下载不会新建实例或绑定 Java，随后新建测试实例验证复用。不会开服。

```sh
node tests/ui/global-library-downloads.mjs "$PLAYWRIGHT_PROJECT" "$(mktemp -d)"
```

`checks.ndjson` 记录任务 ID、阶段、字节、连接次数和耗时。脚本对单个任务设置 90 分钟总时限和 10 分钟无进展上限。页面跟踪实际任务状态，传输层另设空闲超时。遇到失败先看错误码和最后一次进度，避免无意再发起实网下载。

## 打包与许可

[GitHub Actions 工作流](.github/workflows/macos-installers.yml) 在推送到 main 或手动运行时调用[安装镜像脚本](desktop/shell/build_dmg.sh)。每个架构的产物包含 DMG 和 `SHA256SUMS`。在干净、未产生旧打包输出的独立检出中，运行 `bash desktop/shell/build_dmg.sh` 可为本机架构构建安装镜像。文件位于 `desktop/shell/.build/installers/<架构>/`。发布前核对两份安装镜像内的 `BUILD_MANIFEST.json`、原生组件及最终下载的 SHA-256。

安装镜像使用临时签名。先签嵌套助手，保留 Node 官方二进制文件，再签整个应用并执行 `codesign --verify --deep --strict --all-architectures`。内置清单 v2 记录签名前的主程序输入摘要，以及排除主程序、签名目录和清单本身的文件树摘要。外置 `.manifest.release.json` 记录签名后的主程序、文件树和清单摘要。对目标应用运行 `node desktop/shell/package.mjs "$PWD" "$APP" --verify-release-manifest "$APP.manifest.release.json" --artifact-dir "$APP"`，以完整性和 Git 来源验证为准。临时签名不能验证发布者身份，未经过 Apple 公证。

如设置 `MC001_NODE_ARCHIVE_DIR`，请放入清单指定的原始 Node 归档。构建会复制后验证 SHA-256，缺失、链接或摘要不符均会失败。未指定目录时，镜像脚本从官方地址下载并进行相同校验。

在独立检出中构建。先安装依赖并完成前端生产构建，再用与[版本清单](desktop/shell/node-versions.json)一致的官方 arm64 Node 执行以下命令。

```sh
canonical_file="$(mktemp)"
git ls-files -z -- backend | LC_ALL=C sort -z | xargs -0 shasum -a 256 > "$canonical_file"
MC001_RELEASE=1 MC001_CANONICAL_FILE="$canonical_file" bash desktop/shell/build_and_smoke.sh
rm -f "$canonical_file"
```

arm64 应用输出为 `desktop/shell/.build/BlockIsle.app`。将 `MC001_PACKAGE_APP` 指向待验应用，可运行 `node --test tests/acceptance/round74-packaged-process-gate.test.mjs` 验证包内启动。应用随附 Node、运行依赖许可证和 NOTICE。浏览器端的许可汇编路径为 `/app/LICENSES.txt`。本项目源码尚未指定授权条款。

## 维护倒计时

- `InstanceActions.tsx` 和 `MaintenanceCountdown.tsx` 受 `meta.capabilities.maintenanceCountdown` 控制。立即操作沿用原接口，选择稍后执行时带上打开窗口时的 `isolation.startedAtMs`。重启仍需复核核心收据和指纹。不要自动替换失效的确认。
- `backend/runtime/maintenance-countdown.js` 管理本进程内的计划。以服务器时间为准，后台停止不补跑。涉及身份、维护锁、回执或正常退出时，请保留[到期检查](docs/API.md#延时正常停服与重启)。状态查询和撤销与单个实例、单个计划绑定。
- 运行 `node --test backend/tests/maintenance-countdown.test.js` 和 `npm --prefix frontend test -- src/api/maintenance.contract.test.ts src/features/instances/InstanceActions`。实机验证应使用隔离服务器，在倒计时时关闭浏览器，检查游戏通知、新旧进程切换、保存和失效请求。

## Java 运行时引用

- [JavaSwitch](frontend/src/features/library/JavaSwitch.tsx) 只在列表返回 `canRebindMany` 且有合格候选时展示入口。不得以 `canManage` 推断本机权限。预览和确认各提交一次，禁止自动重试。确认结果不明时重新读绑定。
- 批量操作见 [JavaService.rebindMany](backend/runtime/java-service.js) 和 [接口约定](docs/API.md#java-运行时)。使用原生运行时和已知兼容矩阵，禁止联网、执行新 Java 或改变当前进程。保留过期预览、并发提交、事务回滚和权限回归，见 [服务端测试](backend/tests/java-rebind-many.test.js) 与 [浏览器组件测试](frontend/src/features/library/JavaSwitch.test.tsx)。

- [JavaReferences](frontend/src/features/library/JavaReferences.tsx)按需读取 `GET /runtimes/{id}/references`，入口依赖 `canViewReferences`。服务端在 [app.js](backend/server/app.js)检查全局 read 与 admin，[JavaRuntimeGc](backend/runtime/java-gc.js)按运行时 ID 或登记路径合并当前绑定与进程记录。回收判断仍走原预检。
- [选择官方 Java](frontend/src/features/library/JavaLibraryDownload.tsx)仅依据运行时的 `major` 和服务端提供的 `preferredArchitecture` 预选。没有可用主版本时留空，不能从版本文本推断。禁止因预选自动下载、改绑、重启或回收。回归覆盖 `backend/tests/java-runtime-references.test.js` 和 `frontend/src/features/library/JavaReferences.test.tsx`。

## 多服内存预演

- 入口由 `meta.capabilities.memoryPreview` 控制。全局 `admin` 和 `read` 才能使用 [POST /api/v1/memory/preview](docs/API.md)。按顺序提交 1 到 16 个不同的实例 ID，一次采样，结果不可用于实际启动授权。
- [InstanceMemory](backend/runtime/instance-memory.js) 与启动检查共用内存计算。已占用或缺少 Java 的项目跳过，只有符合预算的项目扣减余额。均衡建议独立计算。不得借用预留、排队启动、保存设置或回传本地路径。
- [预演页面](frontend/src/features/instances/MemoryPlanner.tsx) 仅在显式操作时发送请求。只在当前会话保留顺序，选择或状态变化时撤销旧请求。变更时同时运行 [接口测试](backend/tests/memory-preview.test.js)、[预算测试](backend/tests/instance-memory.test.js) 和 [前端测试](frontend/src/features/instances/MemoryPlanner.test.tsx)。

## 实例首启与运行状态

概览与启动弹窗通过 `useStartupCheck` 共享当前实例的 `startup-eligibility`。检查仅表示前置条件，提交前必须再次读取并比对核心凭证和指纹。启动时后端再次核验文件与 EULA。端口配置检查涵盖 1–65535，自动分配仍使用高端口。实例操作、删除和本机会话分别读取 `meta.canOperateInstances`、`canDeleteInstance` 和 `localSession`。地址复制还要求页面来自回环主机且 `port-status` 证明本实例拥有该监听端口。旧后端没有这些证据时不展示可复制地址。

执行 `npm --prefix frontend test` 和 `node --test backend/tests/startup-eligibility.test.js`。在具备测试授权的环境下，[克隆双服脚本](docs/INSTANCE_CLONE.md)还覆盖空实例引导、端口冲突后的修复跳转、显式核心确认、浏览器启停及连接地址。脚本拦截剪贴板写入核对内容，避免覆盖系统剪贴板。Java 登记和核心凭证使用隔离夹具，未通过脚本下载游戏。
