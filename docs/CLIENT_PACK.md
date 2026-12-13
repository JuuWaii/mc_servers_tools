# 方屿 BlockIsle · 玩家客户端包

## 服主和玩家

在实例页的「玩家客户端」选择「下载客户端包」，将生成的 `.mrpack` 分享给玩家。也可先选「查看清单」，核对游戏版本、加载器、必需和可选模组，再复制安装指引。模组服直接下载时也会自动检查，并列出未放入玩家包的公开项目、排除原因和原包误标提示。分享给玩家的安装指引不包含排除项。服务端变更后请重新检查。浏览器需要支持 Web Crypto 的本机或 HTTPS 环境。

玩家可在 [Prism Launcher 的整合包导入界面](https://prismlauncher.org/wiki/getting-started/download-modpacks/)选择「添加实例 → 导入」，打开收到的文件，在启动器里按提示下载所需内容，使用拥有 Java 版的账号启动，再添加服务器。服务器地址由服主另行告知。原版玩家也可以在 [Minecraft 官方启动器](https://www.minecraft.net/download)中直接选择相同游戏版本。

文件采用 [Modrinth 整合包格式 v1](https://support.modrinth.com/en/articles/8802351-modrinth-modpack-format-mrpack)。ZIP 中只有 `modrinth.index.json`，内含版本、公开下载地址、大小及 SHA-1、SHA-512。包内没有游戏本体、JAR、插件、存档、私有配置、账号、实例名、服务器地址或宿主路径。通过界面保存时默认使用 `BlockIsle-client-清单版本前12位.mrpack`。未提前核对版本的桌面保存会建议 `BlockIsle-client.mrpack`。需要配套脚本、资源包、着色器、覆盖文件或定制配置的整合包，请向作者获取完整客户端。

核对模组时，方屿会并行请求同一批模组的公开项目资料和版本资料。两者都通过核验后才能导出。核对过程中可以点「中止核对」，浏览器获取或校验文件时可以点「中止下载」。在 Mac 桌面应用的系统保存窗口中点「取消」即可放弃保存。

## 给老玩家换包

例如，周末联机服把 Fabric 升了一个版本，又加了两个玩家需要的模组。你想知道朋友手里的包还能不能用。

1. 在「实例 → 概览 → 玩家客户端」点「查看清单」，确认当前服务端的版本。检查模组来源时，方屿会查询公开版本资料。
2. 点「比较旧客户端包」，选择上次发给玩家的 `.mrpack`。本次比较在当前设备的内存中完成，不上传文件、读取压缩包外的路径或访问旧清单中的网址。可随时中止比较。
3. 先看游戏和加载器的版本，再看新增、替换、移除与必需性变化。改动多时可按类型筛选、翻页。下载量只计算新增和替换的模组，启动器还可能需要其他文件。
4. 如果有变化，下载新包，再点「复制变更与指引」。简版列出前 8 项，超过 8 项可复制全部。把说明和新包发给玩家，请他们在启动器中新建实例导入。保留旧实例，确认进服无误后再处理旧文件。

![本机比较示例。Fabric 加载器升级，新增两个模组，另有一个从可选变为必需。](images/client-changes.png)

*截图使用隔离测试服的清单和一份模拟旧清单。实际结果由你选择的文件和服务端版本决定。*

**看到「清单一致」** 代表两个包中的游戏、加载器和模组清单相符。它无法判断玩家后来装了哪些文件，也不会修改启动器、下载模组或删除旧实例。

**选不到文件或读不出来** 时，请使用方屿直接导出的文件。可以重命名，但不要解压、改写或重新打包。文件上限为 4 MiB，最多 512 个模组。普通整合包可以用导入功能处理。校验通过只表示内部数据一致，仍应从可信的服主获取文件。旧后台缺少模组校验字段时，先更新后台或直接下载当前包。

## 版本和来源

| 服务端 | 提供给玩家的内容 |
| --- | --- |
| Vanilla、Paper、Purpur、Folia | 相同 Minecraft 版本的原版客户端，不打包插件 |
| Fabric | Minecraft 与 `fabric-loader`。核对已安装启动器的收据和 Fabric 官方 URL 中的加载器版本 |
| Forge、NeoForge | Minecraft 与 `forge` 或 `neoforge`。已安装受管核心须匹配项目支持的确切安装器与启动清单 |

- 有活动安装收据时重新检查核心文件或启动清单的 SHA-256、大小和版本。没有收据且没有对应核心文件时，可按实例明确配置的版本生成方案，清单标注尚未核验安装；加载器缺失或只有 `latest` 时拒绝猜测。检查针对磁盘上的配置和文件，未证明正在运行的进程已加载这些内容。
- 启用的模组必须能追溯到组件安装记录或原始整合包。先核对本地文件及其记录，再经项目现有的受限 HTTPS 适配器向 Modrinth 批量查询[公开版本](https://docs.modrinth.com/api/operations/getversions/)与[公开项目](https://docs.modrinth.com/api/operations/getprojects/)。只发送记录中的项目和版本 ID，不上传文件、未知 JAR 的摘要、实例标识或本机凭据。
- 精确匹配游戏、加载器、项目类型、发布状态、文件大小及两种摘要。仅采用公开版本记录中经校验的 `cdn.modrinth.com` 文件地址。排除服务端专用项，额外检查已安装 Fabric 模组的环境声明。双端兼容性不明、来源不可信、授权缺失或显式保留所有权利、依赖缺失、版本冲突、重复项目和文件变更均中止生成。必需项目依赖的可选项目会提升为必需。仅核对公开记录中的依赖关系，无法保证模组作者未声明的依赖、运行期行为或所有启动器的兼容性。
- 原包把某个模组同时标为客户端和服务端必需时，只有在磁盘上已实际安装、原包和公开版本的文件大小及 SHA-1、SHA-512 一致、公开下载地址与发布文件匹配、授权和版本核验通过，且 Modrinth 项目明确声明客户端不支持、服务端必需时，才会纠正该标记并从玩家包排除。服务端文件和原包保持不变。单凭文件名、Fabric 通用环境标记或缺失的项目记录无法纠正标记。若玩家包里的其他模组依赖被排除项，仍会中止导出并提示相关项目。
- 导入过 `.mrpack` 的模组服从校验过的原始缓存或导入收件箱读取清单，保留原包仅客户端和可选的模组。原包缺失时恢复原始下载缓存或将相同字节的原包按原名放回收件箱。手工 JAR 请换成组件页中相符的公开版本。不要通过修改索引绕过检查。
- 每实例同时检查一次，后台最多三次，单次限时 45 秒。最多 512 个候选模组、每个 512 MiB、原包 1 GiB、累计读取上限 4 GiB。目录链接、嵌套模组目录及无法安全读取的文件不参与导出，检查会失败并提示处理。

## 接口与验证

两个接口均要求当前会话具备本实例的 `read` 和 `operate` 权限。全部操作只读，无需停服或启动 Java。

- `GET /api/v1/instances/{uuid}/client-pack` 返回 `ready`。不可用时包含 `code` 与可操作的 `message`。可用时返回 `dependencies`、`mods`、`downloadBytes`、`excluded`、`configuredOnly`、`imported` 和 `versionId`。`mods` 中的 `project`、`version`、`size`、`sha512` 和 `client` 用于本地比对。`excluded` 为数量，`exclusions` 逐项列出公开名称、版本 ID、原因（`modrinth`、`fabric` 或 `pack`）以及是否纠正了原包的客户端必需标记（`corrected`）。
- `GET /api/v1/instances/{uuid}/client-pack/download` 重新核验文件和会话。预览后使用带双引号的 `If-Match` 绑定 64 位小写十六进制 `versionId`。方案变更或无法验证时返回 409。成功返回 `application/zip`、`Content-Length`、`Content-Disposition`、`Cache-Control: no-store`、带双引号的 `ETag` 及 `x-blockisle-sha256`。ETag 表示清单方案，后者校验整个 ZIP 文件。为兼容旧版客户端，直接请求下载接口时响应头中的文件名仍含实例 UUID。界面校验响应头后另拟分享文件名。
- WebKit 消息 `saveClientPack` 只传 `instanceId` 和可选的 `versionId`。客户端处理 `saved`、`cancelled` 或 `error`，出现 `CLIENT_PACK_CHANGED` 时要求重新检查。原生取消或失败后不会触发第二次浏览器下载。
- 前端入口为 `<ClientPack instance={instance} />`。使用 `ApiClient.getInstance` 返回的原始实例详情对象，保留其与当前会话请求的关联。组件不会自动联网扫描。

在仓库根目录运行以下离线回归。

```sh
node --test backend/tests/client-pack.test.js backend/tests/api.test.js backend/tests/import.test.js
npm --prefix frontend run typecheck
npm --prefix frontend test -- src/features/client-pack src/api/client.test.ts
```

联网验收可以在隔离数据根创建 1.21.4 Fabric 0.16.14 实例，通过受管组件安装 Modrinth Fabric API 的 `p96k10UR` 版本。下载后检查 ZIP 唯一条目、公开 URL 和双摘要，使用导入器在新的隔离目录回灌并重新导出，比对两个文件的 SHA-256。只修改测试实例中的模组副本，确认再次下载被拒绝。
