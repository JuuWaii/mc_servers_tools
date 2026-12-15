# backend/storage — 快照/恢复/存储模块（M1）

R4 存档与 R10/R11 存储部分的实现。设计、实测与未测项见 `docs/STORAGE.md`；
可行性探针与测试工具见 `tests/storage/`。

## 边界

- 只依赖 Node 22 内置模块（`node:fs`/`stream`/`crypto`/`zlib`/`worker_threads`/`node:sqlite` 仅由 runtime 传入连接）。
- **不**建 HTTP server（路由由 `backend/server/modules.js` 挂到 `/api/v1/storage/...`）。
- **不**建库/跑迁移：表由 `backend/db/migrations/0005_storage_schema.sql` 创建，storage 只提交 SQL 草案并复用 runtime 的连接。
- **不**实现进程生命周期/鉴权/日志；热备通过 `runtime.adapterFor(instanceId)` 的 `CoreSaveAdapter` 协议。
- 不把活跃 region 直接 copy 当可靠备份：适配器 unsupported 时默认拒绝运行中快照（路由同步 409），可显式 `stopIfRunning` 走停服备份。
- 扫描默认 **任意 vanished 失败**；仅 adapter `transientFiles()` 声明的 basename 白名单可忽略并写入 meta `ignored[]`（用户可见）；配额预扫描是 best-effort，不作为一致性依据。
- APFS clone 仅同卷可选加速（受控 `cp -c` 子进程，绝对路径/参数数组/无 shell/结果核对）；默认 portable 流式 copy，失败/跨卷自动 fallback。

## 使用

```js
import { createStorageService, InMemoryStorageRepository } from './index.js';

const storage = createStorageService({
  repo,                    // StorageRepository（生产：SqliteStorageRepository(services.instances.db)）
  runtime,                 // { get, isRunning, adapterFor?, stop? }
  events: bus,             // EventBus.publish(topic, data, {instanceId})
  hashConcurrency: 1,      // 1=低影响（默认）；停服/手动最多 2
  allowClone: true,
  cpPath: '/bin/cp',
  quotaMarginBytes: 256 * 1024 * 1024,
});

const worlds = storage.listWorlds(instanceId);
const snap = await storage.createSnapshot(instanceId, { kind: 'manual', mode: 'auto' });
const ok = await storage.verifySnapshot(instanceId, snap.id);
await storage.restore(instanceId, { snapshotId: snap.id }); // 默认生产恢复：先停机，失败不动原世界
```

`runtime` 端口（与 API §10 一致）：

```ts
runtime.get(instanceId): Instance
runtime.isRunning(instanceId): boolean
runtime.adapterFor(instanceId): { capability(): 'hot'|'unsupported'; quiesce(): Promise<{evidence}>; release(): Promise<void> }
runtime.stop(instanceId, { graceful: boolean, timeoutMs: number }): Promise<{ stopped: boolean, pid: number|null }>
```

## HTTP 路由（/api/v1/storage；规范路径 `/api/v1/instances/{id}/backups` 由 runtime 重写）

| 方法 | 路径 | 权限 |
|---|---|---|
| GET | `/instances/{id}/worlds` | read |
| GET | `/instances/{id}/snapshots`（别名 `/backups`，支持 `worldId/cursor/limit`） | read |
| POST | `/instances/{id}/snapshots`（body: `worldId?/worldRelPath?/kind/mode/stopIfRunning/clone`） | operate |
| GET | `/instances/{id}/snapshots/{snapId}` | read |
| POST | `/instances/{id}/snapshots/{snapId}/verify`（body: `sample?`；同步 200，内部异步） | operate |
| GET | `/instances/{id}/snapshots/{snapId}/manifest?offset&limit` | read |
| DELETE | `/instances/{id}/snapshots/{snapId}?force=1` | operate |
| POST | `/instances/{id}/snapshots/{snapId}/restore`（别名 `/backups/{id}/restore`） | operate |
| POST | `/instances/{id}/restores`（body: `snapshotId/mode/confirmVersionChange/preRestoreSnapshot`） | operate |
| GET | `/instances/{id}/restores` / `/restores/{jobId}` | read |
| POST | `/instances/{id}/retention`、`/retention/preview`、`/retention/apply`（通用规则，执行时重新计算） | operate |
| POST | `/api/v1/instances/{id}/retention/scheduled-preview`、`/retention/scheduled-apply`（仅规范路由，单世界自动备份） | read + operate |

[自动备份清理契约](../../docs/API.md#自动备份清理)要求执行前核对一次性清单，禁止降级到通用接口。存储排他期间检查同一批快照和删除保护。

实例 ACL 用 `session.instanceIds`；scope 用 `session.scopes`（GET=read，写=operate）。

## 测试

```bash
bash tests/storage/run-tests.sh   # 73 测试（串行），约 45s
```

测试只用 `.local/storage-test/` 合成数据，不启动真实 Minecraft（EULA 未同意）。

## 与 runtime 的 in-process 契约（方案 A：runtime 单调度引擎）

runtime 在 `backend/server/main.js` 装配时调用一次，routes 与调度器共用同一单例：

```js
import { getStorageService } from '../storage/bootstrap.js';
// ...构造好 services repos/instanceService/processManager/operations...
const storage = getStorageService({ services, config, bus });
// services.storage 也会被挂上同一个实例，供调度器/其它模块 in-process 使用（不起 HTTP、不带 token）

storage.isBusy(instanceId);              // {busy, kinds:['snapshot'|'restore'|'retention'], operationIds:[]}
await storage.createScheduledSnapshot(instanceId, {
  mode: 'auto'|'stopped', stopIfRunning: false, clone: true,
  operationId,                           // runtime Operation id（对账 isBusy.operationIds）
  signal,                                // runtime Operation 的 AbortSignal（取消）
});
await storage.applyRetention(instanceId, {
  keepLast, maxAgeMs, maxTotalBytes, keepPreRestore, protectIds,
}, { preview: false });                  // -> {preview, deleted, kept, skipped}
```

**持久锁（task36，storage-write）**：手动 HTTP create/restore（含 `?sync=1`）、retention apply、delete 必须走 `services.instanceLocks.acquire(instanceId,{purpose:'storage-write',waitMs:2000,...})`；缺失 provider → 503 `LOCK_UNAVAILABLE`（fail-closed）。锁顺序 `InstanceMaintenance(内存)` → `instance_operation_lock(DB)`，只在内层抢 DB 锁；Operation 的 AbortSignal 用于等锁取消。scheduled 路径由 runtime 调度器持锁 in-process 调用 storage（不经过 routes，不嵌套加锁）。

**本 slice 语义（与 `docs/LOCKS.md` 对齐）**：
- 只支持**停服手动备份**：running 实例 create/restore → 409 `INSTANCE_RUNNING`，提示用户先显式 stop；backup/restore **不自动 stop**；`mode:hot`/`scheduled` HTTP 入口明确 501 `NOT_IMPLEMENTED`；`stopIfRunning` 400。
- production restore 要求实例已 stopped；失败保留原世界（staging 校验通过才 swap，失败回滚）。
- 覆盖段：stopped snapshot（确认 stopped+读开始→index ready）、restore（stop 之后全段）、retention/delete 短段；verify/list/manifest 不持锁。
- 冲突：start/config/core 持锁时 storage 操作有限等待（交互 ≤2s）→ 409 `LOCK_TIMEOUT`；storage 持锁时 runtime 侧对 start/config/core 返回 409 `INSTANCE_BUSY`。
- 两实例互不影响；测试用真实 `InstanceLocks` + 临时 DB（migration 0014），不碰 dev/真实世界。

约束（runtime 调度器负责）：
- 同一实例 save/snapshot/restore **串行**，全局并发≤2；发 `save-all flush` 前先查 `isBusy`，busy 时跳过/延后，禁止与 quiesce/copy 重叠。
- `createScheduledSnapshot` 只接受 `kind=scheduled`（不接受 manual）；运行中无 hot adapter/无法确认 → 409，不得运行中直接 copy。
- retention 只由 storage 删除快照；runtime 只透传 policy、不解释/不删文件；`storage_schedules` 预留 schema 废弃不写（单表 `instance_schedule` 归 runtime）。
- 热备仍不声称：真实 MC save-off/flush 回显未验证，capabilities 的 `hotBackup` 不写 true。

## 与 runtime 的对接要点

1. `ProcessManager.adapterFor(instanceId)` + 带 expect/timeout 的 console 确认（save-off/save-all flush），storage 才能把 hot 备份从"拒绝"变成可用；协议与测试已就绪。
2. 迁移 0005 已由 runtime 合并；storage 表变更继续走 SQL 草案评审。
3. `app.js` 若也要暴露文档路径 `/api/v1/instances/{id}/backups`，委派到 storage 的 handler 即可（模块本身只处理 `/api/v1/storage/...`）。
4. 已接 Operation：create/restore 默认 202 + `/api/v1/operations/{id}` poll/cancel；`?sync=1` 仅测试/运维。
5. 生产 repo：`routes.mjs` 自动使用 `services.instances.db` + 迁移 0005；缺表时明确 503 `STORAGE_DB_NOT_MIGRATED`（不降级内存索引）。也可显式注入 `services.storageRepository`。
