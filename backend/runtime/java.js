// Java executable validation + restricted probing (R10).
// A user-supplied path is never a general command runner: only `<...>/bin/java`
// is accepted, only a fixed probe argv is used, and the child env is sanitized.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { macArchitectures } from './mac-binary.js';
import { ERRORS } from '../core/errors.js';

export const STRIPPED_ENV = Object.freeze([
  'JAVA_TOOL_OPTIONS',
  '_JAVA_OPTIONS',
  'JDK_JAVA_OPTIONS',
  'CLASSPATH',
  'JAVA_HOME',
  // Dynamic loader injection (QA R-3).
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  'DYLD_FALLBACK_LIBRARY_PATH',
  'NODE_OPTIONS',
  'npm_config_node_options',
]);

export const DEFAULT_JAVA_ROOTS = Object.freeze([
  '/usr/bin/java',
  '/Library/Java/JavaVirtualMachines',
  '/System/Library/Java/JavaVirtualMachines',
  path.join(os.homedir(), 'Library/Java/JavaVirtualMachines'),
  path.join(os.homedir(), '.sdkman/candidates/java'),
  path.join(os.homedir(), '.jdks'),
]);

const PROBE_ARGV = ['-XshowSettings:properties', '-version'];
const PROBE_TIMEOUT_MS = 10000;
const PROBE_MAX_BUFFER = 1024 * 1024;
const UNSAFE_JAVA_PATH_CHAR = /[\u0000-\u001f\u007f<>|&;$`\\"']/;

/** Sanitized environment for probes and for future Minecraft children. */
export function buildJavaEnv(baseEnv = process.env, { instanceRoot = null } = {}) {
  const env = {};
  for (const key of ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ']) {
    if (typeof baseEnv[key] === 'string') env[key] = baseEnv[key];
  }
  if (instanceRoot) {
    env.TMPDIR = path.join(instanceRoot, 'tmp');
    env.HOME = baseEnv.HOME ?? '';
  }
  return env;
}

export function normalizeArch(value) {
  const arch = String(value ?? '').toLowerCase();
  if (arch === 'aarch64' || arch === 'arm64') return 'arm64';
  if (arch === 'x86_64' || arch === 'amd64' || arch === 'x64') return 'x86_64';
  return 'unknown';
}

/**
 * Validate that `input` is an absolute path to an executable named java and
 * return its real path. Rejects relative paths, shell metacharacters and
 * directories.
 */
export function resolveJavaExecutable(input) {
  if (typeof input !== 'string' || input.length === 0 || input.length > 4096) {
    throw ERRORS.JAVA_IMPORT_INVALID('java 路径为空或过长');
  }
  if (!path.isAbsolute(input)) throw ERRORS.JAVA_IMPORT_INVALID('必须使用绝对路径');
  if (UNSAFE_JAVA_PATH_CHAR.test(input)) throw ERRORS.JAVA_IMPORT_INVALID('路径包含不允许的字符');
  if (input.split(path.sep).includes('..')) throw ERRORS.JAVA_IMPORT_INVALID('路径不得使用 ..');
  if (path.basename(input).toLowerCase() !== 'java') throw ERRORS.JAVA_IMPORT_INVALID('路径必须指向名为 java 的可执行文件');
  let real;
  try {
    real = fs.realpathSync(input);
  } catch {
    throw ERRORS.JAVA_IMPORT_INVALID('java 路径不存在');
  }
  if (UNSAFE_JAVA_PATH_CHAR.test(real)) throw ERRORS.JAVA_IMPORT_INVALID('解析后的路径包含不允许的字符');
  if (path.basename(real) !== 'java' || path.basename(path.dirname(real)) !== 'bin') {
    throw ERRORS.JAVA_IMPORT_INVALID('解析后的路径必须指向 bin/java');
  }
  let stat;
  try {
    stat = fs.statSync(real);
  } catch {
    throw ERRORS.JAVA_IMPORT_INVALID('无法读取 java 文件');
  }
  if (!stat.isFile()) throw ERRORS.JAVA_IMPORT_INVALID('java 路径不是普通文件');
  try {
    fs.accessSync(real, fs.constants.X_OK);
  } catch {
    throw ERRORS.JAVA_IMPORT_INVALID('java 文件不可执行');
  }
  return real;
}

// A stable path is part of the binding, but the installation can change on
// disk. Check registry metadata without I/O in the startup projection, then
// check the actual executable again immediately before a child can run.
export function javaRebindIssue(runtime) {
  if (process.platform !== 'darwin' || !runtime) return null;
  if ((runtime.realPath ?? runtime.resolvedAbsPath) === '/usr/bin/java') {
    return { code: 'JAVA_SYSTEM_BINDING_REQUIRES_REBIND',
      message: '旧绑定指向系统 Java 入口，请重新登记具体 Java 并绑定实例。' };
  }
  const host = nativeJavaArch();
  const arch = [runtime.arch ?? runtime.resolvedArch, runtime.binaryArch].map(normalizeArch)
    .find(value => value !== 'unknown' && value !== host);
  if (arch) return { code: 'JAVA_NATIVE_ARCH_REQUIRED', message: nativeGuidance(host, arch) };
  return null;
}

function nativeGuidance(host, arch = null) {
  const found = arch ? '当前 Java 是 ' + arch + ' 版本。' : '未找到适合这台 Mac 的 Java。';
  return found + '请在「Java 运行时」下载 ' + host + ' 版，或在实例中自动配置 Java。';
}

export function nativeJavaLibraries(file) {
  const home = path.dirname(path.dirname(file));
  return ['lib/libjli.dylib', 'lib/server/libjvm.dylib', 'jre/lib/jli/libjli.dylib', 'jre/lib/server/libjvm.dylib']
    .map(relative => path.join(home, relative));
}

export function assertNativeJava(file) {
  if (process.platform !== 'darwin') return;
  const host = nativeJavaArch();
  const paths = [file, ...nativeJavaLibraries(file)];
  let binary = 'unknown';
  for (const current of paths) {
    if (current !== file && !fs.existsSync(current)) continue;
    let slices;
    try {
      const real = fs.realpathSync(current);
      if (real === '/usr/bin/java') throw new Error('dispatcher');
      slices = macArchitectures(real);
    } catch {
      throw ERRORS.JAVA_PROBE_FAILED('无法检查 Java 文件，请重新登记或自动配置 Java。');
    }
    // User-provided scripts have no Mach-O slices. A script still has to
    // pass the existing fixed probe and report a native JVM before binding.
    if (current === file && slices === null) continue;
    if (!slices?.includes(host)) throw ERRORS.JAVA_PROBE_FAILED(nativeGuidance(host, slices?.[0]));
    if (current === file) binary = host;
  }
  return binary;
}

export function assertNativeJavaBinding(binding, { inspectFile = true } = {}) {
  const issue = javaRebindIssue(binding);
  if (issue) throw ERRORS.CONFLICT(issue.message, { code: issue.code });
  if (inspectFile) assertNativeJava(binding.realPath ?? binding.resolvedAbsPath);
}

// macOS's /usr/bin/java stub may dispatch straight into an Intel-only JDK,
// even when the stub itself is universal. Discover a home without running
// the default JVM. The caller rechecks its allowlist and pins the real path.
function systemLauncher(resolveHome, env) {
  if (!resolveHome) throw ERRORS.JAVA_IMPORT_INVALID('请登记具体 JDK 的 bin/java 路径。');
  const arch = nativeJavaArch();
  const result = spawnSync('/usr/libexec/java_home', ['-F', '-a', arch], {
    env: buildJavaEnv(env), timeout: 5000, maxBuffer: 16384, encoding: 'utf8',
  });
  if (result.status !== 0 || !result.stdout?.trim()) throw ERRORS.JAVA_PROBE_FAILED(nativeGuidance(arch));
  return resolveHome(result.stdout.trim());
}

/**
 * Run the fixed probe and parse vendor/version/arch. Returns a runtime record
 * draft (not persisted).
 */
export function probeJava(absPath, { env = process.env, resolveDispatchedJava } = {}) {
  const launcher = resolveJavaExecutable(absPath);
  const dispatched = process.platform === 'darwin' && launcher === '/usr/bin/java';
  const realPath = dispatched ? systemLauncher(resolveDispatchedJava, env) : launcher;
  const macArch = assertNativeJava(realPath);
  const result = spawnSync(realPath, PROBE_ARGV, {
    env: buildJavaEnv(env),
    timeout: PROBE_TIMEOUT_MS,
    maxBuffer: PROBE_MAX_BUFFER,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.error) throw ERRORS.JAVA_PROBE_FAILED(`无法执行 java：${result.error.message}`);
  if (result.status !== 0) {
    throw ERRORS.JAVA_PROBE_FAILED(`java 探测退出码 ${result.status}`);
  }
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  const properties = parseProperties(output);
  const version = properties['java.version'];
  const vendor = properties['java.vendor'];
  const arch = properties['os.arch'];
  const javaHome = properties['java.home'];
  if (!version || !vendor) throw ERRORS.JAVA_PROBE_FAILED('探测输出缺少 java.version/java.vendor');
  const major = Number(version.replace(/^1\./, '').match(/^\d+(?=[._+\-]|$)/)?.[0]);
  if (!Number.isSafeInteger(major) || major < 1) throw ERRORS.JAVA_PROBE_FAILED('无法识别 Java 主版本');
  const osArch = normalizeArch(arch);
  if (process.platform === 'darwin' && osArch !== nativeJavaArch()) {
    throw ERRORS.JAVA_PROBE_FAILED(nativeGuidance(nativeJavaArch(), osArch));
  }
  const resolved = dispatched ? resolveDispatchedJava(javaHome) : realPath;
  if (resolved !== realPath) {
    // Some Java 8 JDKs report the embedded jre/ as java.home.
    if (major !== 8 || resolved !== path.resolve(realPath, '../../jre/bin/java')) {
      throw ERRORS.JAVA_PROBE_FAILED('Java 报告的安装位置已变化，请直接选择 JDK 的 bin/java。');
    }
    assertNativeJava(resolved);
  }
  const binaryArch = macArch ?? probeBinaryArch(resolved, osArch);
  const warnings = [];
  if (binaryArch !== 'unknown' && binaryArch !== osArch) {
    warnings.push(`binary_arch=${binaryArch} vs os_arch=${osArch}（按实际 JVM 架构记录）`);
  }
  return {
    realPath: resolved,
    absPath: dispatched ? resolved : absPath,
    vendor,
    version: properties['java.runtime.version'] || version,
    major,
    arch: osArch, // actual JVM architecture
    binaryArch,
    rosetta: false,
    warnings,
    javaHome: javaHome ?? null,
    probedAtMs: Date.now(),
  };
}

function probeBinaryArch(javaPath, osArch) {
  try {
    const result = spawnSync('/usr/bin/file', ['-b', javaPath], {
      env: buildJavaEnv(),
      timeout: 5000,
      maxBuffer: 64 * 1024,
      encoding: 'utf8',
    });
    const text = String(result.stdout ?? '');
    if (/x86_64/.test(text) && /arm64/.test(text)) return osArch;
    if (/x86_64/.test(text)) return 'x86_64';
    if (/arm64|aarch64|ARM aarch64/.test(text)) return 'arm64';
  } catch {
    /* best effort */
  }
  return 'unknown';
}

function isAppleSilicon() {
  if (os.arch() === 'arm64') return true;
  const result = spawnSync('/usr/sbin/sysctl', ['-n', 'hw.optional.arm64'], {
    env: buildJavaEnv(), timeout: 5000, maxBuffer: 1024, encoding: 'utf8',
  });
  return result.stdout?.trim() === '1';
}

let detectedArch;
export function nativeJavaArch() {
  return detectedArch ??= process.platform === 'darwin' && isAppleSilicon() ? 'arm64' : normalizeArch(os.arch());
}

export function isAllowedJavaPath(realPath, extraRoots = [], { includeDefaults = true } = {}) {
  const contains = (root) => realPath === root || realPath.startsWith(`${root}${path.sep}`);
  if (includeDefaults && DEFAULT_JAVA_ROOTS.some(contains)) return true;
  const canonicalRoots = includeDefaults ? ['/usr/bin/java', ...extraRoots] : extraRoots;
  return canonicalRoots.some((root) => {
    const location = path.resolve(root);
    try {
      if (location !== '/usr/bin/java' && fs.lstatSync(location).isSymbolicLink()) return false;
      return contains(fs.realpathSync(location));
    } catch {
      return false;
    }
  });
}

function parseProperties(output) {
  const props = {};
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/^\s{2,}([\w.-]+)\s*=\s*(.+?)\s*$/);
    if (match) props[match[1]] = match[2];
  }
  return props;
}
