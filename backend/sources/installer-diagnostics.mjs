// Output is untrusted. Keep one bounded overlap per pipe and the highest
// priority signal, never a log, path, exception message or upstream URL.
const SIGNALS = [
  ['INSTALLER_SANDBOX_UNAVAILABLE', /sandbox-exec:|sandbox initialization failed/i],
  ['INSTALLER_DISK_FULL', /no space left on device|disk quota exceeded|\b(?:ENOSPC|EDQUOT)\b/i],
  ['INSTALLER_PERMISSION_DENIED', /AccessDeniedException|permission denied|operation not permitted|read-only file system/i],
  ['INSTALLER_INTEGRITY_FAILED', /(?:checksum|hash|signature) (?:mismatch|verification failed)|invalid (?:signature|checksum)|failed to verify (?:signature|checksum)/i],
  ['INSTALLER_TLS_FAILED', /SSLHandshakeException|SSLPeerUnverifiedException|PKIX path|unable to find valid certification path|certificate verify failed/i],
  ['INSTALLER_NETWORK_FAILED', /UnknownHostException|ConnectException|SocketTimeoutException|NoRouteToHostException|connection (?:reset|timed out|refused|aborted)|read timed out|network is unreachable|premature (?:end of|EOF)|unexpected end of file from server/i],
  ['INSTALLER_DEPENDENCY_DOWNLOAD_FAILED', /failed to download|download failed|error downloading|could not download|failed to fetch (?:library|dependencies)/i],
];

export const INSTALLER_GUIDANCE = Object.freeze({
  INSTALLER_SANDBOX_UNAVAILABLE: '无法启用安装隔离。请检查 macOS 的安全策略，恢复隔离能力后再试。',
  INSTALLER_DISK_FULL: '安装空间不足。请释放数据目录所在磁盘的空间，再确认安装。',
  INSTALLER_PERMISSION_DENIED: '安装器没有所需的文件访问权限。请检查数据目录是否可写，保留系统安全限制。',
  INSTALLER_INTEGRITY_FAILED: '安装文件校验未通过。请重新获取官方安装计划并核对构建，切勿绕过校验。',
  INSTALLER_TLS_FAILED: '安装器无法验证安全连接。请检查系统时间、Java 证书和网络代理，勿关闭证书校验。',
  INSTALLER_NETWORK_FAILED: '安装器连接依赖源失败。请检查网络、域名解析和代理，恢复后再确认安装。',
  INSTALLER_DEPENDENCY_DOWNLOAD_FAILED: '官方安装器未能下载所需依赖。请检查网络和依赖源可用性，稍后再确认安装。',
  INSTALLER_TIMEOUT: '官方安装器运行超过 10 分钟。请检查依赖下载网络和系统负载，再确认安装。',
  INSTALLER_EXECUTION_FAILED: '官方安装器未正常完成，原因未确定。请核对 Java、核心版本和磁盘空间，再确认安装。',
  INSTALLER_SPAWN_FAILED: '无法启动官方安装器。请检查绑定的 Java 和系统执行权限。',
  INSTALLER_PREPARATION_FAILED: '核心准备失败。请核对实例状态、Java 和数据目录，再生成安装计划。',
});

export class InstallerDiagnostics {
  #priority = SIGNALS.length;
  #tails = { stdout: '', stderr: '' };

  observe(stream, chunk) {
    for (let offset = 0; offset < chunk.length && this.#priority > 0; offset += 8192) {
      const text = this.#tails[stream] + chunk.toString('latin1', offset, offset + 8192);
      for (let index = 0; index < this.#priority; index++) {
        if (SIGNALS[index][1].test(text)) {
          this.#priority = index;
          break;
        }
      }
      this.#tails[stream] = text.slice(-128);
    }
  }

  get code() { return SIGNALS[this.#priority]?.[0] ?? 'INSTALLER_EXECUTION_FAILED'; }
}
