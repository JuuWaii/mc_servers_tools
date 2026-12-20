<p align="center">
  <img src="frontend/public/blockisle.png" width="108" height="108" alt="方屿的岛屿图标">
</p>

<h1 align="center">方屿 BlockIsle</h1>

<p align="center">在 Mac 上开一台 Minecraft Java 版服务器，和朋友一起玩。</p>

<p align="center">
  <a href="https://github.com/JuuWaii/mc_servers_tools/releases/latest">下载安装包</a> ·
  <a href="docs/USER_GUIDE.md">使用手册</a> ·
  <a href="https://github.com/JuuWaii/mc_servers_tools/issues">报告问题</a> ·
  <a href="README-AI.md">开发指南</a>
</p>

<p align="center">
  <a href="https://github.com/JuuWaii/mc_servers_tools/actions/workflows/macos-installers.yml"><img src="https://github.com/JuuWaii/mc_servers_tools/actions/workflows/macos-installers.yml/badge.svg?branch=main" alt="macOS 安装包构建状态"></a>
</p>

方屿把 Java、服务端、模组和世界备份放在同一个中文界面里。你可以开一个原版世界，也可以导入整合包，给不同的服务器分配内存和端口。开服后能检查游戏是否响应，给朋友准备客户端包和进服指引。

**我是服主**　选好安装包后，跟着[第一次开服](#第一次开服)创建世界。想开模组服，可以先看[怎样给朋友准备客户端](docs/CLIENT_PACK.md)。

**我来进服**　拿到 `.mrpack` 后，用兼容的启动器导入新实例。进不去时，先用[玩家工具](#玩家工具)检查缺失或版本不符的模组。

> 游戏默认仅允许本机连接。给朋友发包时，还要单独提供他们能连到的游戏地址。方屿不会自动把服务器开放到公网。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/overview-dark.png">
  <img src="docs/images/overview.png" alt="方屿实例概览，包括运行状态、核心、游戏版本、端口和在线人数">
</picture>

## 下载

适用于 **macOS 13 及以上版本**。从苹果菜单打开「关于本机」，按芯片选择安装包。如果主分支的新版本仍在构建，请从[最新正式版](https://github.com/JuuWaii/mc_servers_tools/releases/latest)下载。

| 这台 Mac 的芯片 | 安装包 |
| --- | --- |
| Apple 芯片（M 系列） | [方屿 1.44.0 · arm64](https://github.com/JuuWaii/mc_servers_tools/releases/download/v1.44.0/BlockIsle-1.44.0-macos-arm64.dmg) |
| Intel 处理器 | [方屿 1.44.0 · x86_64](https://github.com/JuuWaii/mc_servers_tools/releases/download/v1.44.0/BlockIsle-1.44.0-macos-x86_64.dmg) |

打开 DMG，把应用拖入「应用程序」，推出磁盘映像后启动。管理器已内含运行环境，开服用的 Java 可在应用内下载。

当前构建使用临时签名（ad hoc），没有 Apple Developer ID 签名，未经 Apple 公证。首次打开时 macOS 可能提示无法验证开发者。[查看 Apple 的安全提示说明](https://support.apple.com/zh-cn/102445)。请从本仓库 [Releases](https://github.com/JuuWaii/mc_servers_tools/releases) 下载，在终端输入 `shasum -a 256` 和一个空格，将 DMG 拖入终端并回车，对照 [SHA256SUMS](https://github.com/JuuWaii/mc_servers_tools/releases/download/v1.44.0/SHA256SUMS) 中同名文件的校验值。

从旧版升级前，请先停服、备份数据并选择「停止服务并退出」。

<details>
<summary>更新、迁移和安装问题</summary>

已经安装方屿？在 Mac 菜单栏点「方屿 BlockIsle → 检查更新…」，就能查看适合本机的安装包。可直接在窗口内[下载、暂停、续传并校验 DMG](docs/USER_GUIDE.md#检查更新与校验安装包)。下载慢时，可勾选「尝试双路下载」。双路不限速时，暂停或两次自动重连后仍中断，可在原窗口继续下载，复用先收完的后段。联机时可把安装包限在 2 MiB/s，两路共享上限。窗口会显示接收速度、写入进度和预计剩余时间。网络短暂中断时最多自动重连两次，等待期间仍可暂停。也可以用浏览器下载。

> [!IMPORTANT]
> 从 MC-001 升级会沿用旧数据。请在旧版先正常停服，选择「停止服务并退出」，并离线备份整个 `~/Library/Application Support/MC001`。只关窗口或按 ⌘Q 会保留后台。[升级与退回步骤](docs/USER_GUIDE.md#从旧版升级或退回)

**打开后提示芯片不匹配或应用缺少组件？** [安装助手](docs/USER_GUIDE.md#选错安装包或应用文件不完整)可以为这台 Mac 查找合适的正式版。即使版本号相同，也可以重新下载并校验。

**从 0.x 升级**　旧版更新器只识别两位以内的次版本号，因此方屿在 0.99 之后进入 1.x。先备份重要世界，再退出应用、替换原程序。新版继续使用原来的数据目录，无需重新创建实例。

</details>

## 第一次开服

1. **创建实例**　点「新建实例」，填名称、核心和游戏版本。初次尝试可以选 Vanilla，端口留空自动分配。
2. **准备环境**　在实例概览按「开服准备」的顺序配置 Java、安装核心。高亮按钮会指向接下来要做的步骤。阅读 [Minecraft 最终用户许可协议](https://www.minecraft.net/zh-hans/eula)，同意后在本机应用里确认。
3. **启动并加入**　确认信任这份核心后点「启动」。在概览点「[进服检查](docs/USER_GUIDE.md#检查游戏能否加入)」，复制本机地址。在同一台 Mac 的游戏里打开「多人游戏 → 直接连接」，粘贴地址。
4. **邀请朋友**　在「玩家客户端」里点「导出玩家套件」。把 ZIP 和朋友能连接的**游戏地址**分开发送。游戏默认仅监听本机。如果已有游戏转发地址，可在「进服检查」中[制作邀请图](docs/USER_GUIDE.md#制作游戏邀请)。玩家解压后，用支持该格式的启动器导入里面的 `.mrpack`，登录自己的游戏账号即可。

## 玩家工具

**只想加入朋友的服务器？** 无需安装管理器。第一次玩，直接把服主发来的 `.mrpack` 导入兼容的启动器。已经装好游戏和加载器，可以按需要保存下面的网页，用浏览器打开。

| 我想做什么 | 保存到电脑 | 需要联网吗 |
| --- | --- | --- |
| 进服报错，看看缺了什么，或[找出旧包留下的模组](docs/CLIENT_PACK.md#找出旧包留下的模组) | [离线核对工具](https://github.com/JuuWaii/mc_servers_tools/releases/download/v1.44.0/BlockIsle-Check.html) | 全程离线，只读你选择的文件 |
| [连续下载为一个 ZIP](docs/CLIENT_PACK.md#连续下载为一个-zip)、[复用旧 ZIP](docs/CLIENT_PACK.md#复用上次保存的模组-zip) 或[本地 JAR](docs/CLIENT_PACK.md#用本地-jar-补齐)，或[合并各批 ZIP](docs/CLIENT_PACK.md#合并各批-zip) | [玩家下载工具](https://github.com/JuuWaii/mc_servers_tools/releases/download/v1.44.0/BlockIsle-Mods.html) | 下载时连接 Modrinth |

两个网页都接受方屿导出的 `.mrpack` 或玩家套件 ZIP。打开前可对照[该版发行说明](https://github.com/JuuWaii/mc_servers_tools/releases/tag/v1.44.0)核实各自的 SHA-256。

<details>
<summary>调整下载顺序、暂停和续传</summary>

- **要新开一个游戏实例**，先核对旧实例的模组，再选[为新实例组包](docs/CLIENT_PACK.md#为新实例组包)。可以复用已匹配的文件，补齐缺少的部分，连续保存为一份 ZIP。全部匹配时可以离线组包。
- **有几个大模组特别慢**，可[调整同时下载的文件数](docs/CLIENT_PACK.md#调整同时下载的文件数)，给[一个大模组用双路](docs/CLIENT_PACK.md#一个大模组下得慢)，暂停后也可以[同时补齐前后两段](docs/CLIENT_PACK.md#继续下载时也用双路)，试试[大文件优先](docs/CLIENT_PACK.md#先下载较大的模组)，或[把某个模组移到队首](docs/CLIENT_PACK.md#让某个模组先下载)。
- **提示分段不可用**，点「单路重试」。有问题的模组会从头下载，已验证的模组会保留。
- **想关掉浏览器**，逐批下载时可以先[保存下载进度](docs/CLIENT_PACK.md#关掉浏览器后继续下载)，保留原清单。下次打开清单后，载入进度即可。
- **下载源限流**，可以[先保存已验证的模组](docs/CLIENT_PACK.md#下载源繁忙时怎样继续)。响应超时可以[延长等待](docs/CLIENT_PACK.md#下载超时时多等一会)。反复断开时，可[只重下未完成的文件](docs/CLIENT_PACK.md#续传一直失败时)。

[查看完整步骤](docs/CLIENT_PACK.md#只下载缺少的模组)

</details>

## 常用功能

| 想做什么 | 在哪里操作 |
| --- | --- |
| 管理多台服务器 | 在「实例概览」[按版本、端口和状态筛选](docs/USER_GUIDE.md#在实例概览筛选多台服务器)。按 [⌘K](docs/USER_GUIDE.md#从搜索直达某台服务器) 输入 `实例名 客户端` 或 `端口 日志` 可直接跳转。想测试新模组？[克隆实例](docs/INSTANCE_CLONE.md)可为已安装的受管 Forge 和 NeoForge 创建独立的新世界。也可[更改端口](docs/INSTANCE_PORT_CHANGE.md)或[估算开服内存](docs/USER_GUIDE.md#估算开服内存)。 |
| 一起开几台服 | 在「实例概览 → [内存预演](docs/USER_GUIDE.md#多服内存预演)」排好开服顺序，看看哪台还差多少内存，比较均衡分配建议。 |
| 下载 Java、服务端和整合包 | 在[下载中心](docs/DOWNLOADS.md)调整顺序、[分段续传](docs/DOWNLOADS.md#哪些文件会分段)。[四连接](docs/DOWNLOADS.md#加快整合包的首次导入)可并行下载小模组和加载器依赖，开服后或[每天固定时段](docs/DOWNLOADS.md#每天定时限速)可自动限速。文件收齐后，还能查看[磁盘校验进度](docs/DOWNLOADS.md#文件下完后还在校验)。 |
| 两个文件同时在下，急用其中一个 | 已限速时，在「下载中心 → [优先分配带宽](docs/DOWNLOADS.md#让急用的文件先下完)」点正在下载的 Java 或核心。两个文件会按约 3 比 1 分配带宽，另一个仍可继续。 |
| 更换旧版 Java | 在「Java 运行时」点[查看引用实例](docs/USER_GUIDE.md#查看哪些实例在用这份-java)，区分当前进程和下次启动。可预选同一主版本的原生 Java。本机管理员可先预览，再为多个实例一起更换下次启动的 Java。 |
| 读不到版本或 Java 信息 | [查看失败步骤](docs/DOWNLOADS.md#读取官方版本失败)，恢复后在原处重试。遇到限流时先等倒计时结束。 |
| 下载快结束时变慢 | 大文件可以用 1、2 或 4 个连接。空闲连接会分担剩余工作，速度持续过低时会[尝试重连](docs/DOWNLOADS.md#下载快结束时突然变慢)。导入整合包支持[并行下载](docs/DOWNLOADS.md#加快整合包的首次导入)和[复用已校验的小文件](docs/DOWNLOADS.md#再次导入整合包时复用小文件)。 |
| 下次打开还能找到下载记录 | 在「下载中心 → [保存的记录](docs/DOWNLOADS.md#重启后查看下载记录)」开启保存。本机可查最近 50 条，核对过版本的 Java 和核心还能再次下载。 |
| 核对下载量 | 在「下载中心 → [最近结束](docs/DOWNLOADS.md#核对实际下载量)」按实例、文件和结果查记录，核对实际接收量、续传进度与总耗时，了解[接收量和文件大小为什么不同](docs/DOWNLOADS.md#接收量和文件大小为什么不同)。 |
| Fabric 第一次启动慢 | 在「启动实例」或概览里[预下载原版服务端](docs/USER_GUIDE.md#加速-fabric-首次启动)。下载中心支持暂停和续传。遇到下载超时，按[异常退出提示](docs/USER_GUIDE.md#fabric-下载原版服务端时超时)恢复。 |
| 开服前检查插件 | 给 Paper、Purpur 和 Folia [查缺少的前置、重名和循环依赖](docs/USER_GUIDE.md#开服前检查服务端插件)，可以直接查看已禁用的文件。 |
| 用已下载的核心再开一台服 | 在核心库点「[安装到实例](docs/DOWNLOADS.md#从已下载核心离线安装)」。已核验的 Vanilla、Paper 和 Folia 可直接新建匹配实例。填名称，端口留空自动分配，确认后离线安装。 |
| 创建模组服 | [按模组版本选核心和 Java](docs/USER_GUIDE.md#选择-forge-或-neoforge)。支持 Forge 1.20.1 和 NeoForge 1.21.1，也可选择两者的 26.3 构建。 |
| 开服前检查模组 | 在「组件」里为 [Fabric](docs/USER_GUIDE.md#开服前检查-fabric-模组)、[Forge 和 NeoForge](docs/USER_GUIDE.md#开服前检查-forge-和-neoforge-模组) 检查前置依赖和版本。缺少前置时可把 ID 带到安装窗口。 |
| 找模组和插件 | 从资源市场浏览，或在「组件」按当前核心与游戏版本筛选。翻页中断可[从失败页继续](docs/USER_GUIDE.md#继续中断的搜索)，读取计划失败可[保留所选版本再核对](docs/USER_GUIDE.md#保留所选版本再核对)。可[选择兼容版本](docs/USER_GUIDE.md#选择模组或插件版本)、[逐项补齐前置](docs/USER_GUIDE.md#安装缺少的前置)、[检查兼容更新](docs/USER_GUIDE.md#检查模组和插件更新)。查询中断可[只补查失败和漏查的项](docs/USER_GUIDE.md#补查未完成的组件)。[插件设置](docs/PLUGIN_SETTINGS.md)提供中文和原字段名对照。 |
| 调整规则、管理玩家 | 在「服务器属性」编辑 `server.properties`，在「玩家与终端」[搜索和回看日志](docs/USER_GUIDE.md#搜索和回看日志)、管理在线玩家或按 Tab 补全命令。 |
| 服务器意外退出 | 在实例「概览」看[排查建议](docs/USER_GUIDE.md#服务器意外退出)，跳到对应日志行，或复制不含原始日志的摘要。 |
| 切换网络后状态不再更新 | 在底部点[立即重连](docs/USER_GUIDE.md#恢复实时状态和日志)。如果只有日志中断，可以在「玩家与终端」单独重连日志。 |
| 排查 Mac 组件提示 | 先核对安装包和 Java 的架构，再在本机[检查哪些插件或模组带有 Intel 原生库](docs/USER_GUIDE.md#检查-mac-原生库)。 |
| 游戏中只想看一眼 | 在 Mac 的「窗口」菜单[切换到轻量看板](docs/USER_GUIDE.md#用轻量看板查看本机)，查看服务器状态、在线人数和下载速度。 |
| 让朋友临时查看在线情况 | 在「设置 → 连接与认证」选定服务器，生成[一次性看板邀请](docs/USER_GUIDE.md#让朋友临时查看状态)。其他设备需已有受信访问路径。 |
| 大文件快下完时变慢 | 展开[分段详情](docs/DOWNLOADS.md#查看分段进度)查看哪个分段还在传。方屿会让空闲连接分担慢段。只剩一条连接时，符合条件的任务还能[手动重连一次](docs/DOWNLOADS.md#手动重新连接)。 |
| 继续上次没下完的文件 | 在下载中心[查看保留的断点](docs/DOWNLOADS.md#重启后找回未下完的文件)，可[一次核对并续传多份 Java 和核心](docs/DOWNLOADS.md#批量续传-java-和核心)。查询超时可只重查失败项。暂时没空下完时，可在本机[把一份断点延长至 7 天](docs/DOWNLOADS.md#把一份断点延长至-7-天)。其他文件从原入口重试。空间不够时可[查看还差多少空间](docs/DOWNLOADS.md#下载磁盘空间不足)，清理后再试。 |
| 留时间给玩家下线 | 点「停止」或「重启」，选择[稍后执行](docs/USER_GUIDE.md#给玩家留几分钟下线)。后台会发游戏内提醒，倒计时期间可以撤销。 |
| 保护世界 | 在「存档」安排定时备份，按份数或天数[试算清理范围](docs/BACKUPS.md#清理旧的自动备份)。下载世界备份时可以[暂停和继续](docs/BACKUPS.md#暂停后继续下载备份)，[短暂断线后自动续传](docs/BACKUPS.md#备份下载中断怎么办)。也能导入备份、停服恢复世界。 |
| 发给玩家一套匹配的配置 | 在「玩家客户端」核对模组并[导出客户端包](docs/CLIENT_PACK.md)。手动放入的模组可在本机[扫描并识别来源](docs/CLIENT_PACK.md#没有旧包时从本机识别)。[查询受限时](docs/CLIENT_PACK.md#扫描或查询失败怎么办)，也能用[旧包或版本编号补充来源](docs/CLIENT_PACK.md#已有旧包或公开版本编号)。已有可信 HTTPS 入口时，核对通过的包也能生成[一次性领取码](docs/CLIENT_PACK.md#用领取码发给一名玩家)。 |
| 告诉老玩家这次改了什么 | [比较之前的包](docs/CLIENT_PACK.md#给老玩家换包)，查看游戏、加载器和模组变化，复制一份换版说明。旧包留在本机。 |

读不到版本列表时，可以在 Mac 上打开「下载中心 → [检查下载源](docs/DOWNLOADS.md#检查下载源)」。点一下即可检查七个官方目录，也可以只查一个。若下载中途变慢，点[「回看 30 秒」](docs/DOWNLOADS.md#回看下载速度)，再点「定位最大降速」，对照当时各类任务的速度、下载数量和总上限。

<details>
<summary>查看下载中心实机截图</summary>

下载 Java 或服务端大文件时，可点任务里的连接数，[边下边调整](docs/DOWNLOADS.md#下载中调整连接数)。增加连接可以接手还没分配的分段，减少连接时会等当前分段写完。所有连接仍共享总限速。

下载 Java 或服务器核心时，展开[分段详情](docs/DOWNLOADS.md#查看分段进度)，勾选「只看传输中」查看每段的写入速度。只剩一段时，连接数旁会显示还差多少。暂停后，可在支持续传的文件旁[核对实际保存量](docs/DOWNLOADS.md#暂停后保存了多少)。安装 Forge 和 NeoForge 时，还能看到已核对的依赖数与总进度。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/download-dark.png">
  <img src="docs/images/download.png" alt="方屿下载中心展示 Java 下载速度、全局限速、四连接与断点进度">
</picture>

</details>

<details>
<summary>看看 Mac 轻量看板和手机访客页面</summary>

在「窗口 → 在菜单栏显示方屿」打勾，点小岛图标就能查看本机服务器、在线人数、维护时间和下载速度。点实例名称可打开概览，点任务或速度可进入下载中心。想边玩边看速度，选「窗口 → 在菜单栏显示下载速度」。有任务正在下载时，图标旁会显示合计速度。两个选项都默认关闭，开启时会保留当前编辑页面。

想在关窗后省点内存，可以勾选「窗口 → 关闭空闲实例列表 30 秒后收起到菜单栏」。这个选项默认关闭。它只处理本机默认列表，30 秒内重开会回到原页面。最小化和编辑页面照常保留，服务器与下载继续运行。

要立刻释放页面，可先保存编辑，再选「窗口 → 收起到菜单栏…」。如果平时只想保留图标，在[「窗口 → 启动时打开」](docs/USER_GUIDE.md#在-mac-菜单栏查看本机)选「仅菜单栏，不打开窗口」。下次启动时，点小岛图标或程序坞图标即可打开控制台。

也可以切换到下图的[轻量看板](docs/USER_GUIDE.md#用轻量看板查看本机)。蓝色箭头可直达实例或下载中心。图中的四台服务器为示例。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/glance-dark.png">
  <img width="544" src="docs/images/glance.png" alt="轻量看板示例，显示四台服务器的状态和整合包下载进度">
</picture>

访客在浏览器里看到的页面。下图连接了测试用的 Fabric 服务器。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/watch-dark.png">
  <img width="310" src="docs/images/watch.png" alt="临时看板在 375 像素宽的浏览器中显示 Fabric 实例和 0 名在线玩家">
</picture>

</details>

## 服务端与客户端

第一次发包，选「[导出玩家套件](docs/CLIENT_PACK.md#一次发给玩家所需的文件)」。ZIP 里有 `.mrpack` 清单、安装步骤、离线核对工具和文件校验值。只需要更新清单时，点「下载客户端包」即可。

如果朋友已经装好游戏和加载器，可以在模组服勾选「附带模组下载页」。朋友解压后用浏览器打开 `BlockIsle-Mods.html`，选择同包清单和已有的模组，再确认下载缺少的文件。整个套件不含游戏和模组本体。

![玩家客户端区已勾选附带模组下载页，可导出含核对与下载工具的套件](docs/images/player-kit.png)

- **Vanilla、Paper、Purpur、Folia** 对应同版本的原版客户端。服务端插件无需发给玩家。
- **Fabric、Forge、NeoForge** 会核对加载器和可追溯的模组。[受支持的 Forge 和 NeoForge 构建](docs/MANAGED_LOADERS.md)会通过下载中心准备原版服务端和可校验的依赖，再次安装时会核对并复用本地副本。安装器和版本支持范围以应用内计划为准。遇到来源不明、依赖冲突或无法确认兼容性的文件，方屿会指出原因并停止导出。

客户端包只含版本和可验证的公开文件清单。已有可信 HTTPS 入口的服主可以点「分享给玩家」。朋友在浏览器的 `/app/#get-pack` 页面输入领取码，无需登录控制台。领取码 15 分钟内有效一次。没有远程入口时，直接发送 `.mrpack` 即可。

**刚刚领到包，想沿用自己的游戏实例？** 在领取结果点「用这份清单下载模组」，核对现有的 `mods` 文件夹，再点「下载并校验」。已匹配的文件会跳过，可选项按需勾选。不必再次选择客户端包或输入领取码。[查看步骤](docs/CLIENT_PACK.md#用领取码发给一名玩家)

**进服时提示缺少模组？** 在「玩家客户端」或领取页打开[模组核对工具](docs/CLIENT_PACK.md#核对本机模组)，拖入玩家套件 ZIP 或 `.mrpack`，再选择游戏的 `mods` 文件夹。核对在玩家自己的电脑上完成，可以搜索缺失和重复的模组，改过名的文件也能识别。点「保存离线版」可得到一个 HTML 文件，断网也能核对。

**换包后还留着旧版本？** 在核对工具中先选新包，再[加一份旧清单](docs/CLIENT_PACK.md#找出旧包留下的模组)并核对本机文件。工具会标出能认出的旧版 JAR，显示本机是否也找到了新包需要的版本。核对过程不会改动文件。

**朋友不清楚缺了哪个模组？** 请对方在核对工具中展开「向服主反馈」，发送摘要文字或 TXT。服主在「玩家客户端 → 查看清单 → [查看玩家反馈](docs/CLIENT_PACK.md#服主查看玩家反馈)」打开摘要，可以看到对应模组和处理建议。双方各自在本机核对，无需互传游戏文件。

**上次只保存了一部分？** 打开清单后，在「已有模组」区域[选择旧 ZIP](docs/CLIENT_PACK.md#复用上次保存的模组-zip)。可以只下载缺少的模组，也可以把新旧文件合成一份完整的 ZIP。

**只想下载一份 ZIP？** 有多批模组时，把「保存方式」改成[连续下载到一个 ZIP](docs/CLIENT_PACK.md#连续下载为一个-zip)。开始后会按顺序处理各批。中途暂停，也可以提前保存已校验的模组。

**要关掉浏览器？** 暂停后，逐批模式点「保存下载进度」。连续模式有文件只下了一部分时，点[保存本批进度](docs/CLIENT_PACK.md#把进度带到另一台电脑)，再把已校验的模组提前保存为 ZIP。下次打开原清单，点「打开下载进度」并选择 `.biresume` 文件。想把各批合到一起时，先展开「续传到一个 ZIP」，选择之前的 ZIP，核对下载范围后再继续。

[下载缺少的模组](docs/CLIENT_PACK.md#只下载缺少的模组)时，工具只向 Modrinth 请求你选择的文件，核对大小和 SHA-512 后打成 ZIP。确认游戏版本和加载器一致，再把 ZIP 里的模组放进对应实例。也可以[自己从版本页下载并核对](docs/CLIENT_PACK.md#补齐缺少的模组)。

某些整合包还需要专用配置、脚本或资源包，请向作者获取完整客户端。管理面板默认在本机使用。玩家加入游戏不需要控制台令牌，请勿将管理端口或令牌发给玩家。

## 从源码构建

在安装了 Xcode 命令行工具的 Mac 上，用干净的 Git 检出构建本机架构的安装包。

```sh
git clone https://github.com/JuuWaii/mc_servers_tools.git
cd mc_servers_tools
bash desktop/shell/build_dmg.sh
```

脚本会下载并校验固定版本的 Node.js、构建前端与桌面应用，再挂载镜像核验文件。结果位于 `desktop/shell/.build/installers/`。开发环境、测试和接口见[开发与 AI 协作指南](README-AI.md)和 [HTTP API](docs/API.md)。

## 反馈与许可

[提交问题](https://github.com/JuuWaii/mc_servers_tools/issues/new/choose)时请附上方屿版本、macOS 版本、芯片类型、复现步骤和脱敏后的错误码。请勿上传令牌、API 密钥、完整日志或世界数据。

本仓库目前未指定源代码许可。应用内的「许可与使用条款」列出随附依赖的许可。Minecraft、JDK、服务端核心和第三方资源各自适用原有条款。

方屿是独立开发的工具。它并非 Minecraft 官方产品，未经 Mojang 或 Microsoft 认可，与其没有关联。[Minecraft 使用准则](https://www.minecraft.net/en-us/usage-guidelines)
