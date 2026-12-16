import { ApiError } from '../core/errors.js';
import { fetchJson, fetchText, isCertificateFailure, MetadataHttpError, metadataTransportReason, SourcePolicyError } from './http.mjs';

// Only the built-in readers below opt in. Never infer a provider from a host,
// requested version, redirect, exception text or a custom source identifier.
const names = {
  mojang: 'Mojang', paper: 'PaperMC', folia: 'PaperMC 的 Folia', purpur: 'Purpur',
  forge: 'Forge', neoforge: 'NeoForge', fabric: 'Fabric', adoptium: 'Adoptium', modrinth: 'Modrinth',
};
const steps = {
  search: '搜索结果', project: '项目资料',
  versions: '版本目录', version: '版本详情', builds: '构建列表', build: '构建详情',
  loaders: '加载器列表', installers: '安装器列表', releases: 'Java 发行包信息', checksum: '校验文件',
};
const hints = {
  timeout: '等待响应超时，请检查网络后重试。',
  dns: '域名解析失败，请检查网络和 DNS 设置后重试。',
  tls: '无法验证 HTTPS 证书，请核对系统时间和网络环境。',
  network: '连接或读取未完成，请检查网络后重试。',
  policy: '请求未通过下载源安全检查，请核对网络环境。',
  invalid: '返回的信息未通过核验，请稍后重新获取。',
};
const reports = new WeakMap();
export const catalogDetails = error => reports.get(error);

function describe(cause, source, step) {
  if (typeof source !== 'string' || !Object.hasOwn(names, source) || !Object.hasOwn(steps, step) || cause?.code === 'CANCELED') return;
  if (cause instanceof MetadataHttpError) {
    const { retryAfterMs } = cause;
    return { source, step, reason: 'http', upstreamStatus: cause.detail.status, ...(retryAfterMs && { retryAfterMs }) };
  }
  let reason = 'invalid';
  if (isCertificateFailure(cause)) reason = 'tls';
  else if (cause?.code === 'TIMEOUT') reason = 'timeout';
  else if (cause?.code === 'DNS_FAILED') reason = 'dns';
  else if (cause?.code === 'NETWORK_ERROR' && metadataTransportReason(cause) === 'timeout') reason = 'timeout';
  else if (['NETWORK_ERROR', 'HTTP_ERROR'].includes(cause?.code)) reason = 'network';
  else if (['PRIVATE_ADDRESS', 'PRIVATE_ADDRESS_BLOCKED', 'NO_ALLOWLIST', 'URL_NOT_ALLOWED', 'REDIRECT_BLOCKED'].includes(cause?.code)) reason = 'policy';
  return { source, step, reason };
}

function message({ source, step, reason, upstreamStatus, retryAfterMs }) {
  const action = step !== 'checksum' ? steps[step]
    : source === 'adoptium' ? '在 GitHub 发布的校验文件' : '安装器校验文件';
  const prefix = '读取 ' + names[source] + ' ' + action + '失败。';
  if (reason === 'invalid' && step === 'checksum') return prefix + '校验文件无效或与发行信息不一致，请稍后重新核对。';
  if (reason !== 'http') return prefix + hints[reason];
  const advice = retryAfterMs ? '请至少等待 ' + Math.ceil(retryAfterMs / 1000) + ' 秒后再试。'
    : upstreamStatus === 429 ? '请求过于频繁，请稍后重试。'
    : upstreamStatus === 404 ? '请核对版本或构建是否仍可用。' : '请稍后重试。';
  return prefix + '上游返回 HTTP ' + upstreamStatus + '。' + advice;
}

// Preserve each endpoint's HTTP status and error code when it wraps a provider
// failure. Only propagate our closed set of fields, never arbitrary details.
export function catalogFailure(error, cause, source, step) {
  const details = reports.get(cause) ?? describe(cause, source, step);
  if (!details || error.code === 'CANCELLED') return error;
  reports.set(error, details);
  error.message = message(details);
  if (error instanceof ApiError) error.details = details;
  return error;
}

export function invalidCatalog(source, step, code) {
  const error = new SourcePolicyError(code, '下载源返回的信息无效。');
  return catalogFailure(error, error, source, step);
}

async function read(source, step, pending) {
  try { return await pending; }
  catch (error) { throw catalogFailure(error, error, source, step); }
}

export const catalogJson = (source, step, url, options) => read(source, step, fetchJson(url, options));
export const catalogText = (source, step, url, options) => read(source, step, fetchText(url, options));
