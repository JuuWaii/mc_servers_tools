# 方屿 · Forge 与 NeoForge 服务端与依赖预取

在 Mac 上[选择游戏版本和 Java](USER_GUIDE.md#选择-forge-或-neoforge)。只有以下四个构建在用户确认执行安装器后才会预取原版服务端。仅下载、Java 绑定和使用协议确认各自独立。

| Minecraft | 官方安装器 | 隔离任务中相对 work 的输入位置 |
| --- | --- | --- |
| 1.20.1 | [Forge 47.4.28](https://maven.minecraftforge.net/net/minecraftforge/forge/1.20.1-47.4.28/forge-1.20.1-47.4.28-installer.jar) | `libraries/net/minecraft/server/1.20.1/server-1.20.1.jar` |
| 1.21.1 | [NeoForge 21.1.268](https://maven.neoforged.net/releases/net/neoforged/neoforge/21.1.268/neoforge-21.1.268-installer.jar) | `libraries/net/minecraft/server/1.21.1/server-1.21.1.jar` |
| 26.3 | [Forge 66.1.8](https://maven.minecraftforge.net/net/minecraftforge/forge/26.3-66.1.8/forge-26.3-66.1.8-installer.jar) | `libraries/net/minecraft/server/26.3/server-26.3-bundled.jar` |
| 26.3 | [NeoForge 26.3.0.109](https://maven.neoforged.net/releases/net/neoforged/neoforge/26.3.0.109/neoforge-26.3.0.109-installer.jar) | `libraries/net/minecraft/server/26.3/server-26.3.jar` |

以已核对固定哈希的安装器内 `install_profile.json` 的 `serverJarPath` 为准。对 26.3 的静态检查表明 Forge 的 `ServerInstall.run` 调用 `Action.downloadVanilla`，后者在文件已存在时直接返回成功。NeoForge 的 `ServerInstall.run` 在文件已存在时跳过获取版本清单和服务端下载。二者后续处理器都使用 `{MINECRAFT_JAR}`。这些结论只适用于表中精确构建。

### Minecraft 1.20.1 和 1.21.1 的差异

这两套安装器生成 ModLauncher 启动参数。选择依据来自 [Forge 1.20.1 下载页](https://files.minecraftforge.net/net/minecraftforge/forge/index_1.20.1.html)和 [NeoForge 官方仓库](https://maven.neoforged.net/releases/net/neoforged/neoforge/21.1.268/)。这两个构建固定在应用版本中，上游以后更新时不会自行替换。

1. [Mojang 1.20.1](https://piston-meta.mojang.com/v1/packages/c91cc6917f624154c5984cfb19bf40bb84c43dcc/1.20.1.json) 和 [1.21.1](https://piston-meta.mojang.com/v1/packages/0614beae96a61922fc396c3f51a5f9b46895ba6c/1.21.1.json) 的 `downloads.server` 和 `downloads.server_mappings` 给出两个输入的来源、大小与 SHA-1。方屿另核对 SHA-256。映射文件由官方安装器联网获取，已有依赖缓存仍需联网。
2. [固定清单](../backend/sources/loader-modlauncher-pins.mjs)来自安装器的 `install_profile.json`、`version.json` 与实际安装结果。每项均用官方文件逐一核过长度和 SHA-1，并记录 SHA-256。Forge 的 7 个内置项只取安装器下的指定 `maven/` 成员。Mojang 内置库只取指定 `META-INF/libraries/` 成员。MCP Config 和 NeoForm 使用原始 ZIP，交给安装器处理。
3. 发布前复核原版服务端、版本映射、库和参数文件。启动时要求实例、安装记录、精确构建、已绑定的 Java 与文件清单一致。只把核验后的模块路径、类路径和参数作为独立参数传给 Java。不会执行安装器生成的启动脚本或用户参数文件。
4. 已实测安装、在第二个实例复用缓存、端口就绪、手动保存、重启和停服。两版的保存回执不带新版的 `System chat:` 前缀。只有同一个进程在新标记后输出完整且有序的回执，方屿才会确认成功。可用的在线备份范围保持原样。测试使用干净实例，具体模组对日志和启动的影响仍需逐一检查。

## 来源、复用与隔离

[Mojang 26.3 版本清单](https://piston-meta.mojang.com/v1/packages/a49f7d618fe9028d0a983d6dc24c8194b0e5dfb7/26.3.json) 中的 `downloads.server` 指向 `piston-data.mojang.com`，大小为 62,294,556 字节，SHA-1 为 `33680f5f2ac32864d6d7cf5e56a705fdb3e05f4c`。经校验的官方文件在本地实测 SHA-256 为 `d052f14d7a173734fba553711e5b570162e2f2a313267ee31a21b975a679be64`。源码只保存元数据，不附带或再分发游戏文件。

1. 通过安装器校验后，按 SHA-256 查找不可变缓存。已下载的同版本原版核心或上次安装保留的缓存均可复用。发现链接、内容异常或可写的缓存时停止，保留原库。
2. 缺失时使用已有安装操作和下载中心，文件名包含游戏版本，例如 `minecraft-server-26.3.jar`。连接数、分段、断点、暂停和取消沿用下载中心规则。操作进度阶段为 `downloading`，提供字节数、总量和尝试次数。安装器内部此前产生的部分文件不作为可信断点。
3. 只向全新隔离目录独占复制，重算 SHA-1、SHA-256 并检查大小。安装器运行前复查 Java 绑定，运行后验证该文件仍与原始输入一致，连同原有启动文件和运行库一起封存。失败或取消时不发布实例文件，不回退到安装器自行重下原版文件。

## 官方服务端依赖

方屿根据上述安装器的 SHA-256、构建和游戏版本选择内置清单 `backend/sources/loader-library-pins.mjs`。静态核对 26.3 的两个安装器的 `Action.downloadLibraries`、`PostProcessors.getLibraries` 和下载逻辑，服务端安装会合并 `version.json` 与 `install_profile.json` 两处库。安装器对已存在并符合 SHA-1 的文件跳过下载。升级构建时需重新审查服务端处理器、依赖集合、路径及摘要。

| 构建 | 清单选择 | 隔离目录中准备的库 | 依赖全未命中时的网络文件与正文大小 |
| --- | --- | --- | --- |
| Forge 47.4.28 | 官方 Maven 库与 MCP Config，安装器内置 7 项，原版内置 1 项 | 63 | 55 个，12,427,057 字节 |
| NeoForge 21.1.268 | 官方依赖与 NeoForm，原版内置 11 项 | 70 | 59 个，19,734,809 字节 |
| Forge 66.1.8 | 40 + 16 项按坐标去重得 52 项。剔除客户端生成物及安装器内置的 shim、universal，核对服务端引导列表和处理器类路径 | 49 | 47 个，5,395,491 字节 |
| NeoForge 26.3.0.109 | 27 + 30 项去重得 30 项。包含服务端参数中的 28 项、处理器 fatjar 和 universal | 30 | 30 个，13,390,439 字节 |

Forge 66.1.8 的 Guava 和 failureaccess 从已核验的 Mojang 服务端 `META-INF/libraries/` 限量读取，校验后写入两个独立工作副本，允许官方解包步骤重新写入相同字节。表中网络量不含安装器、原版服务端、重试及 Java 自身的其他网络访问。

* 清单按固定 Maven 坐标生成路径。仓库仅限安装器指定的 [Forge Maven](https://maven.minecraftforge.net/)、[NeoForge Maven](https://maven.neoforged.net/releases/) 或 [Mojang 库](https://libraries.minecraft.net/)。拒绝重定向，安装时不查询额外散列或版本元数据。大小和 SHA-1 来自对应安装器，另固定 SHA-256。26.3 上的 Forge 有 38 项取自 `bootstrap-shim.list`，两套清单共 12 项取自官方 Maven 的 `.sha256`，其余 29 项由核对过大小和 SHA-1 的官方文件实测。源码不包含 JAR。
* 优先准备较大的依赖。NeoForge 26.3.0.109 第一项为 [universal 的官方 SHA-256](https://maven.neoforged.net/releases/net/neoforged/neoforge/26.3.0.109/neoforge-26.3.0.109-universal.jar.sha256) 对应的 `neoforge-26.3.0.109-universal.jar`，大小为 7,181,613 字节，SHA-1 为 `aa48a2a5215dac3bf26b2f7808d0f301ebc1323a`，SHA-256 为 `f686cc384737aa29df9441fe79d18eb2df31ac2381f022221ee2d7b4f8aab7e3`。响应或缓存长度错误会以 `INSTALLER_INTEGRITY_FAILED` 阻止安装。
* 单连接设置下依次下载。选择 2 或 4 个连接时，连续缺失的依赖按清单顺序调度，每个文件仍为单流。仅在全局两个文件名额有空位且没有其他任务等待时，才同时取第二个文件。命中缓存或遇到本地提取项时先完成这批下载。全命中时不等网络名额。下载共用普通、开服及时段限速。
* 有其他任务排队时，先释放的名额交给等待者。若两路都未结束，等待约 750 毫秒后可中断借用名额的传输，让出位置。已进入校验的文件等待校验完成。依赖请求收到 429 或 503 后，本次安装的后续依赖回到串行下载。暂停再继续仍须等候原有退避期限。
* 现有清单每个文件都小于 8 MiB。连接中断时，仅对出错的文件按原预算重试。若服务器接受 Range，可在该次传输中从已收前缀续读，返回完整内容时从头核验。暂停、让位或退出后，未完成的文件可能需要重下。取消或任何一项失败时先中止并等待其他传输退出，再清理隔离目录，不会提前运行安装器。
* 单个库通过校验后，独立原子发布到 `cache/loader-libraries/<sha256>/blob`。只复用真实目录中的普通只读单链接文件。重新确认时复制至全新隔离目录，核对大小与 SHA-256，执行安装器前再复核全部副本的双摘要。发现缓存异常时保留原件并拒绝执行。安装器返回后再次按固定大小和 SHA-256 核对发布树，原有启动清单格式不变。取消或后续失败保留已完成的缓存，网络失败报告 `INSTALLER_DEPENDENCY_DOWNLOAD_FAILED`。重新执行安装器仍需用户确认。
* 安装操作沿用 `downloading`。进度中的 `libraryIndex` 从 1 开始，指向当前展示的依赖，`attempt` 对应同一项，`libraryCount` 为总项数。文件可先后完成，`done` 和 `bytes` 合计已完成副本和各路正在接收的有效字节，包含缓存和本地提取。丢弃前缀时数值可回退，重试流量不重复累计。`total` 为固定清单总字节数。进入 `checking-libraries` 时清空计数，按原清单复核后才进入 `installing`。
* 下载中心 `/transfers` 的 `phase` 用 `loader-libraries` 区分依赖与原版服务端。`connections` 表示活动请求数。标签、字节、速度与尝试次数仍按同一个文件显示，例如 `[1 of 30] neoforge-26.3.0.109-universal.jar`。

* 依赖组另有 `libraries` 进度与 `libraryRate` 速率，和导入整合包的 `pack` 互斥。界面与菜单栏合计速度只取组速率，不重复叠加当前文件。见[下载中心](DOWNLOADS.md#查看-forge-和-neoforge-依赖进度)。

## 单次依赖下载中的 HTTPS 连接复用

只有固定依赖清单上的 GET 可使用本次任务的 [HTTPS Agent](https://nodejs.org/api/https.html#class-httpsagent)。不使用全局池或 TLS 会话缓存，不传递凭证，只允许固定的用户代理和续传 Range。每笔请求仍经过下载中心与完整的地址检查，包括重新解析 DNS，拒绝任何包含非公网地址的结果。

两路各用独立的连接池，每路对同一主机最多保留一条空闲连接。选中的公网 IP 变化时销毁该路原连接。复用前还要检查实际远端 IP、端口 443、SNI、TLS 认证状态、[证书主机名](https://nodejs.org/api/tls.html#tlscheckserveridentityhostname-cert)和证书链有效期。复核未通过则重新建立经过正常证书验证的连接。空闲约 5 秒即回收，依赖准备结束、取消或失败时显式销毁全部连接。重试限于现有下载中心对单文件的处理，连接池不重发请求。

在 Node 22.23.4 上用同一组官方依赖做单轮实网对照，分别从空文件缓存按清单顺序下载 Forge 10 项、NeoForge 19 项，共 2,814,772 字节。关闭复用时用时 51.999 秒，开启后用时 22.307 秒。两组均为 29 个 GET，后者有 25 次复用。测试包含文件校验、缓存写入和临时工作副本准备，未计入安装器运行时间。实测受网络及上游缓存影响，不能推算整个安装的固定提速比例。

## 验证

在仓库根目录运行离线测试。安装器和 Java 使用替身，传输用回环 HTTP 和 TLS 夹具，TLS 证书仅在临时目录生成。

```sh
node --test --test-concurrency=1 backend/tests/managed-loader-launch.test.js \
  tests/sources/node/managed-loader-install.test.mjs tests/sources/node/core-library.test.mjs \
  tests/sources/node/durable.test.mjs tests/sources/node/verified-transfer.test.mjs \
  tests/sources/node/transfers.test.mjs tests/sources/node/loader-connections.test.mjs \
  tests/sources/node/loader-throughput.test.mjs tests/sources/node/http.test.mjs
```

### 小文件并发的离线对照

`node --test tests/sources/node/loader-throughput.test.mjs` 按 26.3 两个构建的外部依赖清单顺序和大小生成合成文件。每个 GET 在同一个回环 TLS 服务上等待 32 毫秒再发送正文。测试分别设置默认 2、单连接及 4 个连接，输出冷缓存和热缓存耗时、请求数、并发峰值与连接数，还会核对每份工作副本。延迟模拟的是每次请求的等待成本。

以下对照在同一台 Apple 芯片 Mac 上使用 Node 22.23.4，旧版为 `5f9632d`，两版均采用默认设置。每组从空缓存开始，取 3 次中位数。计时包含下载、文件校验、缓存落盘和独立复制，不含原版服务端、本地提取、安装器执行或游戏启动。

| 外部文件大小分布 | 每次附加等待 | 旧版串行 | 新版双路 | 正文吞吐量变化 |
| --- | ---: | ---: | ---: | ---: |
| Forge，47 项 | 32 ms | 2,579 ms | 1,519 ms | 2.00 → 3.39 MiB/s |
| NeoForge，30 项 | 32 ms | 1,661 ms | 944 ms | 7.69 → 13.53 MiB/s |
| NeoForge，30 项 | 0 ms | 565 ms | 521 ms | 22.60 → 24.51 MiB/s |

两版冷缓存均为每项 1 次 GET，热缓存均为 0 次。32 毫秒组热缓存的 Forge 中位数从 274 毫秒变为 241 毫秒，NeoForge 从 146 毫秒变为 156 毫秒。实验只复现文件大小和请求等待，真实仓库数量、网速、限流及磁盘负载都会影响安装用时。

### 真实安装与再次使用

在 Apple 芯片 Mac 上对提交 `d1e14f0` 做一次联网对照。针对每种核心，在全新的数据目录安装一次，再新建第二台同版本服务器，使用同一资源库。两台服务器的依赖各有独立工作副本。

| 服务器 | 首次安装 | 第二台安装 | 两次安装前后保持原样的外部依赖缓存 |
| --- | ---: | ---: | ---: |
| Forge 66.1.8 | 约 54 秒 | 约 11 秒 | 47 / 47 |
| NeoForge 26.3.0.109 | 约 34 秒 | 约 9 秒 | 30 / 30 |

时间从提交安装任务起算，包括预取和安装器执行，不含准备 Java、创建实例或游戏启动。两次安装均核对了服务端和所有依赖的摘要，并检查第二台的文件与第一台相互独立。首次安装的实例还完成了启动、手动保存、重启和停服。外部仓库和系统缓存会影响时间，这组观测不能保证其他网络下的提速幅度。

### 在 Mac 上复测

[实包脚本与环境准备](../README-AI.md#使用本地应用做串行验收)说明如何使用全新数据目录和已预先下载原版文件的目录。后者也会通过正常核心库接口下载并验证官方文件。

在 Apple 芯片 Mac 上，提交 `7518217` 的两次 NeoForge 冷启动安装分别用约 41 秒和 35 秒完成原版服务端下载，均观测到 4 个连接。两次安装随后因独立依赖的网络错误终止。再次测试时，Forge 与 NeoForge 分别通过核心库准备原版文件，两者都跳过了原版文件的再次下载，并通过正式安装、启动、保存、重启、停服与清理。安装器运行前后的文件标识、修改时间及 SHA-256 一致。

以上观测仅适用于测试时的网络条件。若其他依赖源超时，请确认网络恢复后重新生成计划。已校验的原版文件可供下次确认后复用。
