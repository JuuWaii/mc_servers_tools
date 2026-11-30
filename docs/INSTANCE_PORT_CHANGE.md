# 修改实例端口

在实例详情点「修改端口」，或打开「服务器属性」的「服务器端口」卡片。停服后输入 1–65535 范围内的端口并保存，下次启动后使用新端口连接。运行、启动或停止过程中，编辑器提示先停服。已有实例缺少分配时，可以在同一入口指定端口。

`GET /api/v1/instances/{id}/server-properties` 返回 `portEdit.etag` 和 `portEdit.stopped`。`PATCH` 同路径，正文为 `{ "port": 25566 }`，`If-Match` 使用 `portEdit.etag`。端口保存与其他属性分开提交。读取和写入保留实例级 ACL，写入需要 `operate`。过期端口或配置返回 412。已分配的端口、无法绑定的端口和运行中的实例返回 409。普通文本接口中的 `server-port` 修改由专用端口入口接管。

更新使用实例配置锁和实际 IPv4 回环端口预留，同时提交 SQLite 唯一分配及 `server.properties` 改动。文件内只更新 `server-port`，包括规范化其重复或转义定义。SQLite 提交遇到失败时恢复原文件；进程在提交窗口中断时，启动恢复按持久的旧分配或新分配核对文件摘要。出现外部改动而无法确认文件状态时，保留原件供恢复。端口事务的数据库记录只保存摘要和分配元数据，临时原文副本为 0600 并在事务完成后删除。

## 验收

- `node --test --test-concurrency=1 --test-reporter=spec backend/tests/config.test.js backend/tests/locks.test.js`
- `npm run build --prefix frontend`
- `node tests/ui/instance-port-live.mjs --authorized-isolated-game-eula <JDK17_HOME> <Vanilla_1.20.4_JAR> <Playwright工具目录> <证据空目录>`

浏览器用例启动两个临时 Vanilla 1.20.4 实例，使用不同的最大玩家数识别 Minecraft Status 响应。目标实例先在旧端口启动，再通过页面保存新端口并启动。对照实例在同一验证窗口保持原 PID、端口与配置。用例重启守护进程后再次在新端口启动，最后停止进程并清理临时目录。
