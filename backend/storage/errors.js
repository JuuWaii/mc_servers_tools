// storage 领域错误：复用 backend/core 的 ApiError 形状，code 前缀 STORAGE_。
// API 层按 code 分支；message 中文可展示。
import { ApiError } from '../core/errors.js';

export const STORAGE_ERRORS = {
  MODULE_UNAVAILABLE: () => new ApiError('STORAGE_MODULE_UNAVAILABLE', '存档组件无法加载，请检查应用安装并重启后台。', { status: 503 }),
  INVALID_INSTANCE: (msg = '实例不存在或状态不允许该存储操作') => new ApiError('STORAGE_INVALID_INSTANCE', msg, { status: 404 }),
  INVALID_WORLD: (msg = '世界不存在或未注册', details) => new ApiError('STORAGE_INVALID_WORLD', msg, { status: 404, details }),
  INVALID_SNAPSHOT: (msg = '快照不存在', details) => new ApiError('STORAGE_INVALID_SNAPSHOT', msg, { status: 404, details }),
  QUOTA_EXCEEDED: (details) => new ApiError('STORAGE_INSUFFICIENT_SPACE', '磁盘可用空间不足，无法创建快照', { status: 507, details }),
  LOCK_HELD: (details) => new ApiError('STORAGE_LOCK_HELD', '该实例已有存储操作在进行', { status: 409, details }),
  QUIESCE_UNSUPPORTED: (details) =>
    new ApiError('STORAGE_QUIESCE_UNSUPPORTED', '该核心/适配器不支持一致性热备，请使用停服备份', { status: 409, details }),
  QUIESCE_TIMEOUT: (details) => new ApiError('STORAGE_QUIESCE_TIMEOUT', 'save-off / save-all flush 未在超时内确认', { status: 409, details }),
  QUIESCE_RELEASE_FAILED: (details) =>
    new ApiError('STORAGE_QUIESCE_RELEASE_FAILED', '快照失败或完成后未能恢复 save-on，请立即检查服务器写盘状态', { status: 500, details }),
  INSTANCE_RUNNING: (details) => new ApiError('INSTANCE_RUNNING', '实例正在运行，请先显式停止实例再执行备份/恢复', { status: 409, details }),
  STOP_FAILED: (details) => new ApiError('STORAGE_STOP_FAILED', '实例未能按预期停止', { status: 409, details }),
  SNAPSHOT_FAILED: (msg, details) => new ApiError('STORAGE_SNAPSHOT_FAILED', msg || '快照创建失败', { status: 500, details }),
  SNAPSHOT_VERIFY_FAILED: (details) => new ApiError('STORAGE_SNAPSHOT_VERIFY_FAILED', '快照校验失败（hash/文件不一致）', { status: 409, details }),
  SNAPSHOT_PROTECTED: (details) => new ApiError('STORAGE_SNAPSHOT_PROTECTED', '该快照受保护，不能删除', { status: 409, details }),
  RETENTION_STALE: () => new ApiError('STORAGE_RETENTION_STALE', '定时备份清单已失效，请重新预览后再清理。', { status: 409 }),
  SNAPSHOT_DELETE_FAILED_RESTORED: (details) =>
    new ApiError('STORAGE_SNAPSHOT_DELETE_FAILED_RESTORED', '快照删除失败；实际快照仍完整，已恢复为可用状态', { status: 500, details }),
  SNAPSHOT_DELETE_RECOVERY_REQUIRED: (details) =>
    new ApiError('STORAGE_SNAPSHOT_DELETE_RECOVERY_REQUIRED', '快照删除失败且文件可能不完整，已标记为需恢复（不会冒充已删除/可用）', { status: 409, details }),
  SNAPSHOT_DELETE_CAS_FAILED: (details) =>
    new ApiError('STORAGE_SNAPSHOT_DELETE_CAS_FAILED', '快照删除状态已被并发改变，拒绝覆盖', { status: 409, details }),
  RESTORE_VERSION_INCOMPATIBLE: (details) =>
    new ApiError('STORAGE_RESTORE_VERSION_INCOMPATIBLE', '快照版本与当前实例不兼容；需要沙箱试恢复并显式确认', { status: 409, details }),
  RESTORE_TARGET_UNAVAILABLE: () =>
    new ApiError('STORAGE_RESTORE_TARGET_UNAVAILABLE', '无法确认目标世界，请核对实例中的世界后重试。', { status: 409 }),
  RESTORE_REVIEW_CHANGED: () =>
    new ApiError('STORAGE_RESTORE_REVIEW_CHANGED', '备份或目标世界已变化，请重新检查恢复方案。', { status: 409 }),
  RESTORE_FAILED: (msg, details) => new ApiError('STORAGE_RESTORE_FAILED', msg || '恢复失败，原世界已保持/回滚', { status: 500, details }),
  RESTORE_INTERRUPTED: () =>
    new ApiError('STORAGE_RESTORE_INTERRUPTED', '恢复在发布前中断，原世界目录已保留，可重新恢复。', { status: 409 }),
  RESTORE_RECOVERY_REQUIRED: (details) =>
    new ApiError('STORAGE_RESTORE_RECOVERY_REQUIRED', '世界恢复未能确认。请保留原世界和暂存目录，检查恢复记录后再开服或覆盖世界。', { status: 409, details }),
  PATH_ESCAPE: (details) => new ApiError('PATH_ESCAPE', '路径越界，已拒绝', { status: 400, details }),
  CANCELLED: (details) => new ApiError('STORAGE_CANCELLED', '操作已取消', { status: 409, details }),
  CONFIG_INVALID: (msg) => new ApiError('STORAGE_CONFIG_INVALID', msg || '存储配置不合法', { status: 400 }),
  SOURCE_VANISHED: (details) =>
    new ApiError('STORAGE_SOURCE_VANISHED', '扫描/复制期间源文件消失（可能仍在写盘或存在并发修改）；为保证一致性，本次快照/恢复失败', { status: 409, details }),
  DB_NOT_MIGRATED: (details) =>
    new ApiError('STORAGE_DB_NOT_MIGRATED', '存储表未迁移或数据库不可用；拒绝以内存索引降级（会丢持久化语义）', { status: 503, details }),
  OPERATIONS_UNAVAILABLE: (details) =>
    new ApiError('STORAGE_OPERATIONS_UNAVAILABLE', '异步操作服务不可用，长任务无法安全启动', { status: 503, details }),
};

export function isStorageError(error) {
  return error instanceof ApiError && String(error.code || '').startsWith('STORAGE_');
}
