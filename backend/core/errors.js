// Machine-readable API errors. `message` is user-presentable (Chinese), but
// clients must branch on `code`, never parse the message.
export class ApiError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{status?: number, details?: unknown}} [options]
   */
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = options.status ?? 400;
    this.details = options.details;
  }
}

export const ERRORS = {
  BAD_REQUEST: (msg = '请求参数不合法', details) => new ApiError('BAD_REQUEST', msg, { status: 400, details }),
  ORIGIN_REJECTED_ORIGIN: () => new ApiError('ORIGIN_REJECTED', 'Origin 不被允许', { status: 403 }),
  UNAUTHORIZED: (msg = '缺少或无效的会话令牌') => new ApiError('UNAUTHORIZED', msg, { status: 401 }),
  FORBIDDEN: (msg = '没有权限执行该操作', details) => new ApiError('FORBIDDEN', msg, { status: 403, details }),
  NOT_FOUND: (msg = '资源不存在', details) => new ApiError('NOT_FOUND', msg, { status: 404, details }),
  METHOD_NOT_ALLOWED: (msg = '方法不允许') => new ApiError('METHOD_NOT_ALLOWED', msg, { status: 405 }),
  CONFLICT: (msg = '资源冲突', details) => new ApiError('CONFLICT', msg, { status: 409, details }),
  PAYLOAD_TOO_LARGE: (msg = '请求体超过大小上限') => new ApiError('PAYLOAD_TOO_LARGE', msg, { status: 413 }),
  PRECONDITION_FAILED: (msg = '前置条件不满足', details) => new ApiError('PRECONDITION_FAILED', msg, { status: 412, details }),
  RATE_LIMITED: (msg = '请求过于频繁') => new ApiError('RATE_LIMITED', msg, { status: 429 }),
  INTERNAL: (msg = '服务内部错误') => new ApiError('INTERNAL', msg, { status: 500 }),
  NOT_IMPLEMENTED: (msg = '该能力尚未实现') => new ApiError('NOT_IMPLEMENTED', msg, { status: 501 }),

  INSTANCE_NOT_FOUND: () => new ApiError('INSTANCE_NOT_FOUND', '实例不存在', { status: 404 }),
  INSTANCE_PORT_CONFLICT: (port, owner) =>
    new ApiError('INSTANCE_PORT_CONFLICT', `端口 ${port} 已被占用`, { status: 409, details: { port, occupiedBy: owner } }),
  INSTANCE_NAME_INVALID: (msg = '实例名称不合法') => new ApiError('INSTANCE_NAME_INVALID', msg, { status: 400 }),
  INSTANCE_CORE_UNSUPPORTED: (core) =>
    new ApiError('INSTANCE_CORE_UNSUPPORTED', `暂不支持的核心类型：${core}`, { status: 400, details: { core } }),
  JAVA_RUNTIME_NOT_FOUND: () => new ApiError('JAVA_RUNTIME_NOT_FOUND', 'Java 运行时不存在', { status: 404 }),
  JAVA_IMPORT_INVALID: (msg = 'Java 路径不合法') => new ApiError('JAVA_IMPORT_INVALID', msg, { status: 400 }),
  JAVA_PROBE_FAILED: (msg = 'Java 运行时探测失败') => new ApiError('JAVA_PROBE_FAILED', msg, { status: 422 }),
  JAVA_PROBE_CONSENT_REQUIRED: () =>
    new ApiError('JAVA_PROBE_CONSENT_REQUIRED', '登记用户自带 Java 需要显式同意执行一次只读探测', { status: 409 }),
  JAVA_VERSION_MAJOR_MISMATCH: (required, actual) =>
    new ApiError('JAVA_VERSION_MAJOR_MISMATCH', `该实例需要 Java ${required}，所选运行时是 Java ${actual}`, {
      status: 409,
      details: { required, actual },
    }),
  JAVA_RUNTIME_IN_USE: (details) => new ApiError('JAVA_RUNTIME_IN_USE', '运行时仍被实例引用或正在运行，不能删除', { status: 409, details }),
  EULA_REQUIRED: () => new ApiError('EULA_REQUIRED', '用户尚未明确同意 EULA，不能启动该服务端', { status: 409 }),
  OPERATION_NOT_FOUND: () => new ApiError('OPERATION_NOT_FOUND', '操作不存在', { status: 404 }),
  OPERATION_NOT_CANCELLABLE: () => new ApiError('OPERATION_NOT_CANCELLABLE', '该操作不可取消', { status: 409 }),
  OPERATION_COMMITTING: (details) => new ApiError('OPERATION_COMMITTING', '操作已进入不可取消的提交区', { status: 409, details }),
  RUNTIME_ARCHIVE_INVALID: (msg = 'JDK 归档不合法') => new ApiError('RUNTIME_ARCHIVE_INVALID', msg, { status: 400 }),
  RUNTIME_SHA_MISMATCH: (expected, actual) =>
    new ApiError('RUNTIME_SHA_MISMATCH', 'JDK 归档 SHA256 校验失败', { status: 422, details: { expected, actual } }),
  DISK_SPACE_INSUFFICIENT: (details) => new ApiError('DISK_SPACE_INSUFFICIENT', '磁盘空间不足，拒绝解压', { status: 507, details }),
  RUNTIME_INSTALL_CANCELLED: () => new ApiError('CANCELLED', '运行时安装已取消', { status: 409 }),
  RUNTIME_ALREADY_INSTALLED: (id) => new ApiError('RUNTIME_ALREADY_INSTALLED', '该运行时已安装', { status: 409, details: { runtimeId: id } }),
  PATH_ESCAPE: (details) => new ApiError('PATH_ESCAPE', '路径越界，已拒绝', { status: 400, details }),
  INSTANCE_FORBIDDEN: (instanceId) =>
    new ApiError('INSTANCE_FORBIDDEN', '无权访问该实例', { status: 403, details: { instanceId } }),
  SSE_CONNECTION_LIMIT: () => new ApiError('SSE_CONNECTION_LIMIT', 'SSE 连接数已达上限，请关闭旧连接', { status: 429 }),
  AUTH_RATE_LIMITED: () => new ApiError('AUTH_RATE_LIMITED', '认证失败次数过多，请稍后再试', { status: 429 }),
  INSTANCE_LOCKED: (details) => new ApiError('INSTANCE_LOCKED', '实例已被另一个进程/会话锁定', { status: 409, details }),
  INSTANCE_BUSY: (details) => new ApiError('INSTANCE_BUSY', '实例正在执行其他互斥操作', { status: 409, details }),
  LOCK_TIMEOUT: (details) => new ApiError('LOCK_TIMEOUT', '等待实例操作锁超时', { status: 409, details }),
  LOCK_UNAVAILABLE: () => new ApiError('LOCK_UNAVAILABLE', '实例操作锁服务不可用，拒绝执行写操作', { status: 503 }),
  LOCK_NOT_OWNED: (details) => new ApiError('LOCK_NOT_OWNED', '未持有匹配的实例操作锁', { status: 409, details }),
  LOCK_LOST: (details) => new ApiError('LOCK_LOST', '实例操作锁已丢失', { status: 409, details }),
  JAVA_BINDING_REQUIRED: () => new ApiError('JAVA_BINDING_REQUIRED', '实例尚未绑定 Java 运行时，不能启动', { status: 409 }),
  JAR_NOT_FOUND: (details) => new ApiError('JAR_NOT_FOUND', '未找到可启动的服务端 JAR', { status: 404, details }),
  JAR_TRUST_REQUIRED: () =>
    new ApiError('JAR_TRUST_REQUIRED', '启动未信任的 JAR/脚本需要显式确认信任', { status: 409 }),
  INSTANCE_NOT_RUNNING: () => new ApiError('INSTANCE_NOT_RUNNING', '实例当前未运行', { status: 409 }),
  INSTANCE_MEMORY_INSUFFICIENT: (details) =>
    new ApiError('INSTANCE_MEMORY_INSUFFICIENT', '当前主机内存不足以启动此实例，请释放内存或调整最大堆', { status: 409, details }),
  INSTANCE_ALREADY_RUNNING: () => new ApiError('INSTANCE_ALREADY_RUNNING', '实例已在运行', { status: 409 }),
  PROCESS_IDENTITY_MISMATCH: (details) =>
    new ApiError('PROCESS_IDENTITY_MISMATCH', '进程身份与记录不一致，已拒绝停止/强停', { status: 409, details }),
  ACTION_UNSUPPORTED: (action) => new ApiError('ACTION_UNSUPPORTED', `不支持的动作：${action}`, { status: 400 }),
  INSTANCE_PORT_BUSY: (port) => new ApiError('INSTANCE_PORT_BUSY', `端口 ${port} 当前不可用（可能被其他进程占用）`, { status: 409, details: { port } }),
};

export function errorBody(error, requestId) {
  const apiError = error instanceof ApiError ? error : ERRORS.INTERNAL();
  return {
    error: {
      code: apiError.code,
      message: apiError.message,
      ...(apiError.details === undefined ? {} : { details: apiError.details }),
      requestId,
    },
  };
}
