// Java executable validation + restricted probing (R10).
// A user-supplied path is never a general command runner: only `<...>/bin/java`
// is accepted, only a fixed probe argv is used, and the child env is sanitized.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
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

/**
 * Run the fixed probe and parse vendor/version/arch. Returns a runtime record
 * draft (not persisted).
 */
export function probeJava(absPath, { env = process.env, resolveDispatchedJava } = {}) {
  const realPath = resolveJavaExecutable(absPath);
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
  const resolved = resolveDispatchedJava ? resolveDispatchedJava(javaHome) : realPath;
  const binaryArch = probeBinaryArch(resolved, osArch);
  const rosetta = process.platform === 'darwin' && osArch === 'x86_64' && isAppleSilicon();
  const warnings = [];
  if (binaryArch !== 'unknown' && binaryArch !== osArch) {
    warnings.push(`binary_arch=${binaryArch} vs os_arch=${osArch}（按实际 JVM 架构记录）`);
  }
  if (rosetta) warnings.push('x86_64 JVM 通过 Rosetta 运行');
  return {
    realPath: resolved,
    absPath: resolveDispatchedJava ? resolved : absPath,
    vendor,
    version: properties['java.runtime.version'] || version,
    major,
    arch: osArch, // actual JVM architecture
    binaryArch,
    rosetta,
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

export function nativeJavaArch() {
  return process.platform === 'darwin' && isAppleSilicon() ? 'arm64' : normalizeArch(os.arch());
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
