# 方屿临时看板 API

临时看板让访客查看服主指定的服务器状态。服主只需把一次性邀请码交给同伴，无需交出控制台令牌。以下路径均相对于 `/api/v1`。

## 访问边界

* 看板沿用主服务的回环监听、Host 检查和浏览器来源白名单。签发邀请不会改变监听地址、打开端口、启用远程访问或建立转发。默认只能在本机使用。第二台设备需要已有的受信访问路径，远程代理应使用 HTTPS、保留原始 Origin 和代理标记、关闭敏感内容记录，并只放行访客所需路径。请勿把主服务直接暴露到公网。
* 普通管理客户端从 `GET /meta` 顶层读取 `canManageWatch`。只有服务可用且本机静态全局管理员通过校验时才为 `true`，缺失视为不可用。管理请求使用原有静态 Bearer，要求回环连接、全局 read/operate/admin、同源浏览器请求且无代理标记。签发前会在读完正文后重新验权。只读、实例限定、远程配对会话及独立面板凭证都不能管理。独立面板 TLS 监听器不提供任何看板接口。
* 访客在独立请求中兑换和查询，不得附加控制台凭证。即使明确启用了远程访问，也只有兑换和查询允许配置的远程来源。访客令牌无法访问普通 API、事件流、日志、控制操作或独立面板。
* 凭证只经 JSON 正文或 Authorization 请求头传递，禁止放入 URL、日志、分析事件或持久缓存。不要为这些路径加查询串。客户端可在当前页面内存中暂存访客令牌，遇到 401 时清除令牌及已有状态并停止轮询。所有看板 JSON 响应均带 `Cache-Control: no-store`。
* 授权仅驻留后台进程内，邀请码和令牌只保存 SHA-256 摘要。关闭页面不会撤销授权。撤销、到期或后台重启即失效。签发时绑定实例 ID 和创建时间，任何目标被删除、缺失或替换会使整份授权失效。改名或更换核心、版本会反映在下次查询中。服务器名称会对访客公开，请勿在名称里填写私密信息。

## 服主管理

| 方法和路径 | 输入 | 成功响应 |
| --- | --- | --- |
| `POST /watch/invitations` | JSON 仅含 `instanceIds` 和 `durationMinutes` | 201，返回 `id`、`code`、`expiresAtMs`、`durationMinutes` |
| `GET /watch/invitations` | 无正文 | 200，返回 `items`，每项有 `id`、`instanceIds`、`state`、`createdAtMs`、`expiresAtMs`、`durationMinutes` |
| `DELETE /watch/invitations/{id}` | 无正文，使用邀请 ID | 200，返回 `{"revoked":true}`，可撤销等待兑换和已兑换的授权 |

`instanceIds` 为 1 至 12 个不同且存在的实例 UUID，按选择顺序返回看板条目。查看时长为数字 15、60 或 720 分钟。邀请码为 16 位大写十六进制字符串，仅签发成功时返回一次，界面可按四组四位显示。时间戳均为 Unix 毫秒。

`pending` 的 `expiresAtMs` 是签发后五分钟的兑换截止时间。`active` 的 `expiresAtMs` 是兑换成功后按所选时长计算的查看截止时间。列表不返回原码或令牌。

## 访客

1. `POST /watch/redeem` 提交只含字符串 `code` 的 JSON 对象，不带 Authorization。支持大小写、空白和连字符。有效邀请码只能兑换一次，并发请求至多一个成功。200 返回 `token` 和 `expiresAtMs`，令牌为 64 位小写十六进制字符串。
2. `GET /watch/status` 仅通过 `Authorization: Bearer <访客令牌>` 鉴权。200 返回 `sampledAtMs`、`expiresAtMs` 和 `items`。建议可见时每 10 至 15 秒刷新一次。访客无法选择新的目标。

| 条目字段 | 含义 |
| --- | --- |
| `name` | 当前显示名。疑似地址、标识或路径等不安全名称以“服务器”代替 |
| `core`、`mcVersion` | 核心类型和游戏版本字符串，不可确认时为 `unknown` |
| `state` | `running`、`starting`、`stopping`、`stopped` 或 `unknown`。运行状态依据已有进程记录，不能证明玩家可从外网连接 |
| `playersOnline`、`playersMax` | 当前进程已有采样中的人数与上限。状态采样有效 10 秒，控制台名单采样有效 1.8 秒，仅使用计数。无新鲜数据时为 `null` |
| `uptimeSeconds` | 运行中进程的整秒数，无法确认时为 `null` |
| `tps` | 当前没有可信采样来源，返回 `null` |

访客查询不会触发网络探测、进程命令、磁盘扫描或控制台指令。只有看板开启时，玩家数可能一直为空。客户端应区分 `null` 和实际的零。响应不附带实例 UUID、端口、IP、名单、日志、文件位置或状态原因。

## 限制与失败处理

* POST 使用 `application/json`，正文上限 1,024 字节，同时遵守主服务更低的限制。单进程最多 32 份未过期授权。每分钟最多兑换 20 次，访客状态鉴权失败限 60 次，每份有效授权每分钟最多读取 60 次。
* 400 表示参数、重复实例或请求格式错误。401 表示未认证、邀请码或凭证无效、已撤销或到期。403 表示来源或管理权限不符。404 表示实例、邀请、接口或服务不存在。413 表示正文过大。429 时按 `Retry-After` 等待，达到授权数量上限时可先撤销不用的邀请。
* 邀请码或令牌在响应送达前丢失时，请服主核对列表，撤销对应邀请后再签发。

## 后端回归

在仓库根目录使用项目支持的 Node 运行。测试使用临时数据库、回环 HTTP/TLS 和合成实例。

```sh
node --test backend/tests/{watch-http,remote,remote-sse-revoke,panel-credentials-http,panel-credentials,panel-listener,http-timeouts,minecraft-player-status,minecraft-player-roster}.test.js
```
