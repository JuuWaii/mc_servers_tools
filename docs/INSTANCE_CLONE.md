# 普通实例克隆

## 支持范围

- 仅限有 read、operate 和 admin 权限且未限定实例的会话。源实例必须正常停服。若正式世界恢复尚未确认，连新世界模式也会阻止克隆。请保留原世界、备份及暂存目录，通过任务记录核对恢复结果。安装器形式的 Forge、NeoForge 及待恢复的迁移或组件事务不支持。
- 支持 Vanilla、Paper、Purpur、Folia 和 Fabric 普通实例。已有核心须为受管单 JAR，校验来源、大小和 SHA-256 并建立新凭证。未准备核心或未绑定 Java 的源实例可以克隆，副本仍需补齐相应条件。Java 运行时共享，绑定和启动计划独立。
- 复制手动内存配置、常用游戏属性和索引登记的插件、模组 JAR（保留启停状态）。无受管记录的 JAR、插件配置、数据包、历史版本和整合包附加文件不会作为组件复制。需要整套服务端整合包时请重新导入。组件会以当前系统用户权限执行，请核实来源。
- 默认使用全新 world，省略种子，重设回环监听、端口和正版验证。副本不继承 EULA、管理员、封禁和白名单条目、远程管理设置、备份计划、运行记录、密钥或用户授权。启用白名单的副本需重新添加玩家。
- 勾选世界时仅支持默认目录。复制 level.dat、区块、实体、兴趣点、常见原版地图和计分板数据、标准 UUID 玩家数据、统计和进度，含原版 DIM-1、DIM1 和 Paper 系列的 world_nether、world_the_end。要求有 level.dat。会跳过自定义存储文件、旧副本、会话锁和世界 UID。自定义维度、非空数据包目录或超过十万项目的世界请用存档导出保全。此功能不能替代完整备份。

## 请求及中断

`POST /api/v1/instances/{sourceId}/clone` 接收 `{ "name":"副本", "port":null, "copyWorld":false, "attemptId":"<新 UUID>" }`。返回 202 和源实例的 `instance.clone` 任务。同一源实例和请求 UUID 只受理一次，参数改变会冲突。用 `GET` 同路径带 `?attemptId=...` 恢复任务，成功的 `operation.result.instanceId` 是副本。可按操作 ID 查询或提交取消。浏览器在当前标签页的会话存储中仅记录请求 ID，刷新后可能需要重新登录。若关闭整个标签页，请核对源实例任务和实例列表。

源实例写锁覆盖检查、暂存、校验和提交。克隆前先按选中范围累计文件逻辑大小及目录开销，沿用存档的安全余量（2% 和 256 MiB）。磁盘空间为实时估计，写入途中空间不足也会回滚。复制阶段使用异步文件操作，不接受链接，核对文件身份及时间戳。复制期间请勿用外部程序修改源文件。目标端口在提交前保持预留。数据库同时登记目标、核心、绑定、内存和任务成功结果。重启时中断任务标记为失败，按设备号和 inode 清理未登记的暂存或刚改名的目录，不重放开服，不删除已登记副本。遇到磁盘故障请先恢复可写空间并重启管理器。

## 验收

```sh
node --test --test-concurrency=1 backend/tests/{acl,instance-clone,instance-tasks,operations,import-operation-durability,locks,startup-eligibility}.test.js
npm --prefix frontend test -- CloneInstance DeleteInstanceDialog InstanceActions
npm --prefix frontend run build
```

仅在获得隔离测试游戏协议授权后执行以下命令。需要本机 Chrome、含 playwright-core 的工具目录、JDK 17 和官方 Vanilla 1.20.4 服务端 JAR。脚本检查 JAR 摘要，在独立临时数据目录运行真实守护进程，丢弃浏览器提交响应后刷新、重新登录、找回副本并核对两台服务器的状态及端口释放。

```sh
node tests/ui/instance-clone-live.mjs --authorized-isolated-game-eula "$JDK17_HOME" "$VANILLA_JAR" "$PLAYWRIGHT_PROJECT" "$NEW_EVIDENCE_DIR"
```
