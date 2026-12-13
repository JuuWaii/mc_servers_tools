# 方屿 · Forge 与 NeoForge 原版服务端预取

只有已明确确认、受管安装的以下两个构建会预取原版服务端。仅下载安装器、旧安装的启动验证、Java 绑定和 EULA 门禁维持原有流程。

| Minecraft | 官方安装器 | 隔离任务中相对 work 的输入位置 |
| --- | --- | --- |
| 26.3 | [Forge 66.1.8](https://maven.minecraftforge.net/net/minecraftforge/forge/26.3-66.1.8/forge-26.3-66.1.8-installer.jar) | `libraries/net/minecraft/server/26.3/server-26.3-bundled.jar` |
| 26.3 | [NeoForge 26.3.0.109](https://maven.neoforged.net/releases/net/neoforged/neoforge/26.3.0.109/neoforge-26.3.0.109-installer.jar) | `libraries/net/minecraft/server/26.3/server-26.3.jar` |

以已核对固定哈希的安装器内 `install_profile.json` 的 `serverJarPath` 为准。静态检查表明 Forge 的 `ServerInstall.run` 调用 `Action.downloadVanilla`，后者在文件已存在时直接返回成功。NeoForge 的 `ServerInstall.run` 在文件已存在时跳过获取版本清单和服务端下载。二者后续处理器都使用 `{MINECRAFT_JAR}`。这些结论只适用于表中精确构建。其他依赖仍由官方安装器准备。

## 来源、复用与隔离

[Mojang 26.3 版本清单](https://piston-meta.mojang.com/v1/packages/a49f7d618fe9028d0a983d6dc24c8194b0e5dfb7/26.3.json) 中的 `downloads.server` 指向 `piston-data.mojang.com`，大小为 62,294,556 字节，SHA-1 为 `33680f5f2ac32864d6d7cf5e56a705fdb3e05f4c`。经校验的官方文件在本地实测 SHA-256 为 `d052f14d7a173734fba553711e5b570162e2f2a313267ee31a21b975a679be64`。源码只保存元数据，不附带或再分发游戏文件。

1. 通过安装器校验后，按 SHA-256 查找不可变缓存。已下载的同版本原版核心或上次安装保留的缓存均可复用。发现链接、内容异常或可写的缓存时停止，保留原库。
2. 缺失时使用已有安装操作和下载中心，文件名为 `minecraft-server-26.3.jar`。连接数、分段、断点、暂停和取消沿用下载中心规则。操作进度阶段为 `downloading`，提供字节数、总量和尝试次数。安装器内部此前产生的部分文件不作为可信断点。
3. 只向全新隔离目录独占复制，重算 SHA-1、SHA-256 并检查大小。安装器运行前复查 Java 绑定，运行后验证该文件仍与原始输入一致，连同原有启动文件和运行库一起封存。失败或取消时不发布实例文件，不回退到安装器自行重下原版文件。

## 验证

在仓库根目录运行离线测试。安装器和 Java 使用替身，传输用回环 HTTP 夹具。

```sh
node --test tests/sources/node/managed-loader-install.test.mjs backend/tests/managed-loader-launch.test.js tests/sources/node/core-library.test.mjs
```

实包验收应分别检查缓存未命中时的下载中心进度、命中时的零重复下载、两个安装器的实际输入和最终启动清单。静态检查与离线测试未执行真实 JVM。
