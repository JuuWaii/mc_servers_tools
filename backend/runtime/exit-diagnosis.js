import { MAX_LOG_LINE_BYTES } from './log-buffer.js';

const MAX_LINES = 500;
const MAX_BYTES = 512 * 1024;

// Only unwrap console layouts from the game or loader. Never search within
// arbitrary chat, logger names, HTML or text echoed by a command.
const game = /^(?:\[\d\d:\d\d:\d\d\] )?\[(?:main|ServerMain|Server thread)\/(?<level>INFO|WARN|ERROR|FATAL)\](?: \[(?<logger>[\w./]{1,96})\])?: (?<message>.+)$/;
const minecraft = /^minecraft\/(?:Main|MinecraftServer|DedicatedServer)$/;
const modSorter = /^(?:net\.(?:minecraftforge|neoforged)\.fml\.loading|ne\.(?:mi|ne)\.fm\.lo)\.ModSorter\/LOADING$/;
const paper = /^\[\d\d:\d\d:\d\d (?<level>INFO|WARN|ERROR|FATAL)\]: (?<message>.+)$/;
const ready = /^Done \(\d+(?:\.\d+)?s\)! For help, type "help"(?: or "\?")?$/;
const eula = 'You need to agree to the EULA in order to run the server. Go to eula.txt for more info.';
const fatalHeader = /^(?:Failed to start the [Mm]inecraft server|Failed to start the server|Encountered an unexpected exception|Minecraft has crashed!)$/;
const linkage = /^Error: (?:LinkageError occurred while loading main class [\w.$]+|A JNI error has occurred, please check your installation and try again)$/;
const uncaught = /^(?:Exception in thread "(?:main|Server thread|ServerMain)" |Terminating due to )/;
const wrapper = /^(?:java\.lang\.(?:RuntimeException|ExceptionInInitializerError|IllegalStateException)|net\.minecraft\.ReportedException)(?:: |$)/;
const frame = /^(?:\s+at [\w.$/]+\(|\s+\.\.\. \d+ more$)/;
const bind = /^(?:java\.net\.BindException: (?:bind(?:\(\.\.\))? failed: )?|io\.netty\.channel\.unix\.Errors\$NativeIoException: bind\(\.\.\) failed: )Address already in use(?:: bind)?$/;
const javaVersion = /^java\.lang\.UnsupportedClassVersionError: [^ \t]+ has been compiled by a more recent version of the Java Runtime \(class file version \d+\.\d+\), this version of the Java Runtime only recognizes class file versions up to \d+\.\d+$/;
const worldLock = /^net\.minecraft\.(?:util\.DirectoryLock\$LockException|class_5125\$class_5126): (?:.+[/\\])?session\.lock: already locked \(possibly by other Minecraft instance\?\)$/;
const conflict = /^net\.(?:minecraftforge|neoforged)\.fml\.ModLoadingException: Mod [\w.-]+ requires [\w.-]+ .+$/;

// The installer also downloads loader dependencies. Only attribute a socket
// timeout to the vanilla server when the same uncaught stack proves the call.
const fabricSetup = 'Exception in thread "main" java.lang.RuntimeException: Failed to setup fabric server';
const fabricMain = /^\tat net\.fabricmc\.installer\.ServerLauncher\.main\(ServerLauncher\.java:\d+\)$/;
const socketTimeout = /^Caused by: java\.net\.SocketTimeoutException(?:: (?:Read timed out|[Cc]onnect timed out))?$/;
const jdkFrame = /^\tat java\.base\/(?:java|sun|jdk)\.[\w.$]+\((?:[\w$]+\.java:\d+|Native Method|Unknown Source)\)$/;
const downloadFile = /^\tat net\.fabricmc\.installer\.util\.Utils\.downloadFile\(Utils\.java:\d+\)$/;
const fabricServerStack = [
  fabricMain, socketTimeout, downloadFile,
  /^\tat net\.fabricmc\.installer\.server\.MinecraftServerDownloader\.downloadMinecraftServer\(MinecraftServerDownloader\.java:\d+\)$/,
  /^\tat net\.fabricmc\.installer\.ServerLauncher\.initialise\(ServerLauncher\.java:\d+\)$/,
  fabricMain,
];

function exceptionCode(text) {
  if (bind.test(text)) return 'port';
  if (javaVersion.test(text)) return 'java-version';
  if (worldLock.test(text)) return 'world-lock';
  if (conflict.test(text) ||
      text === 'net.fabricmc.loader.impl.FormattedException: Some of your mods are incompatible with the game or each other!' ||
      text === 'net.fabricmc.loader.impl.discovery.ModResolutionException: Mod resolution encountered an incompatible mod set!') return 'mod-conflict';
  if (/^java\.lang\.OutOfMemoryError: (?:Java heap space|GC overhead limit exceeded)$/.test(text)) return 'heap';
  if (/^java\.lang\.OutOfMemoryError: (?:unable to create native thread(?:: possibly out of memory or process\/resource limits reached)?|Direct buffer memory|Metaspace|Compressed class space)$/.test(text)) return 'native-memory';
  if (/^java\.lang\.OutOfMemoryError: Cannot reserve \d+ bytes of direct buffer memory \(allocated: \d+, limit: \d+\)$/.test(text)) return 'native-memory';
  if (/^java\.(?:io\.IOException|nio\.file\.FileSystemException): (?:.+: )?(?:No space left on device|Disk quota exceeded)$/.test(text)) return 'storage-full';
  if (/^java\.nio\.file\.AccessDeniedException: .+$/.test(text) ||
      /^java\.(?:io\.IOException|nio\.file\.FileSystemException): (?:.+: )?(?:Permission denied|Operation not permitted)$/.test(text) ||
      /^java\.io\.FileNotFoundException: .+ \((?:Permission denied|Operation not permitted)\)$/.test(text)) return 'permission';
  return null;
}

function launcherCode(text, stream) {
  // HotSpot initialization failures may be printed directly to stdout.
  if (/^Could not reserve enough space for (?:\d+[KMG]B )?object heap$/.test(text) ||
      text === '# There is insufficient memory for the Java Runtime Environment to continue.' ||
      /^# Native memory allocation \((?:malloc|mmap)\) failed to (?:allocate|map) \d+ bytes\.(?: Error detail: .+)?$/.test(text)) {
    return 'native-memory';
  }
  if (stream !== 'stderr') return null;
  if (/^(?:Error: (?:Invalid or corrupt jarfile|Unable to access jarfile)|no main manifest attribute, in) .+\.jar$/i.test(text)) return 'invalid-jar';
  return null;
}

// Return the beginning of a contiguous tail. Reject oversized input before
// decoding or matching it; normal ring entries have already been size limited.
function tailStart(entries) {
  const floor = Math.max(0, entries.length - MAX_LINES);
  let remaining = MAX_BYTES;
  let start = entries.length;
  while (start > floor) {
    const line = entries[start - 1]?.line;
    if (typeof line !== 'string' || line.length > MAX_LOG_LINE_BYTES || line.length > remaining) break;
    const bytes = Buffer.byteLength(line);
    if (bytes > MAX_LOG_LINE_BYTES || bytes > remaining) break;
    remaining -= bytes;
    start--;
  }
  return start;
}

// Only the caller knows the run boundary and whether the exit was abnormal.
// A sequence number can start above one when earlier runs share the same ring.
export function diagnoseExit(entries) {
  const start = tailStart(entries);
  let partial = start > 0;
  let code = 'unknown';
  let seq = null;
  // 3 = fatal/launcher or corroborated bind, 2 = explicit server message,
  // 1 = bare stderr exception. Keep the most recent equally strong clue.
  let strength = 0;
  function record(candidate, at, score) {
    if (candidate && score >= strength) {
      code = candidate;
      seq = at;
      strength = score;
    }
  }

  // Track adjacent stack traces independently: stdout and stderr can interleave.
  const context = { stdout: null, stderr: null };
  let started = false;
  let fabric = null;
  for (let i = start; i < entries.length; i++) {
    const { line, stream, seq: at, truncated } = entries[i];
    if (i > start && (!Number.isSafeInteger(entries[i - 1].seq) || at !== entries[i - 1].seq + 1)) {
      partial = true;
      context.stdout = context.stderr = 'other';
      fabric = null;
    }
    if (truncated || !Number.isSafeInteger(at) || at < 1) {
      partial = true;
      if (stream === 'stdout' || stream === 'stderr') context[stream] = 'other';
      fabric = null;
      continue;
    }
    // Unlike general exception clues, require contiguous, unformatted stderr.
    // Only JDK frames may intervene between the timeout and downloadFile.
    if (stream !== 'stderr') fabric = null;
    else if (!started && line === fabricSetup) fabric = { next: 0 };
    else if (fabric) {
      const expected = fabricServerStack[fabric.next];
      if (expected.test(line)) {
        if (expected === socketTimeout) fabric.seq = at;
        if (++fabric.next === fabricServerStack.length) {
          record('fabric-download-timeout', fabric.seq, 3);
          fabric = null;
        }
      } else if (expected !== downloadFile || !jdkFrame.test(line)) fabric = null;
    }
    if (stream !== 'stdout' && stream !== 'stderr') continue;
    const text = line.replace(/\x1b\[[0-9;]{0,32}m/g, '');
    if (/[\x00-\x08\x0a-\x1f\u2028\u2029]/.test(text)) {
      context[stream] = 'other';
      continue;
    }
    const formatted = game.exec(text) ?? paper.exec(text);
    const previous = context[stream];
    context[stream] = 'other';
    if (formatted) {
      const { level, logger, message } = formatted.groups;
      if (logger && !minecraft.test(logger)) {
        const forge = modSorter.test(logger) && message === 'Missing or unsupported mandatory dependencies:';
        const fabric = /^FabricLoader(?:\/Resolution)?$/.test(logger) && message === 'Incompatible mods found!';
        if ((level === 'ERROR' || level === 'FATAL') && (forge || fabric)) record('mod-conflict', at, 2);
        continue;
      }
      if (level === 'INFO') {
        // Successful startup supersedes earlier, recovered startup failures.
        if (ready.test(message)) {
          started = true;
          code = 'unknown';
          seq = null;
          strength = 0;
          context.stdout = context.stderr = null;
        } else if (message === eula) record('eula', at, 2);
      } else if (level === 'WARN') {
        if (message === '**** FAILED TO BIND TO PORT!') context[stream] = 'bind';
        if (previous === 'bind' && message.startsWith('The exception was: ') &&
            bind.test(message.slice('The exception was: '.length))) record('port', at, 3);
      } else if (fatalHeader.test(message)) {
        context[stream] = 'fatal';
      } else if (message === 'Incompatible mods found!') {
        record('mod-conflict', at, 2);
        context[stream] = 'fatal';
      } else {
        record(exceptionCode(message), at, 2);
      }
      continue;
    }
    const launcher = launcherCode(text, stream);
    if (launcher) {
      record(launcher, at, 3);
      continue;
    }
    if (stream === 'stderr' && linkage.test(text)) {
      context[stream] = 'fatal';
      continue;
    }
    const prefix = uncaught.exec(text);
    if (prefix) {
      const cause = text.slice(prefix[0].length);
      const candidate = exceptionCode(cause);
      record(candidate, at, 3);
      if (candidate || wrapper.test(cause)) context[stream] = 'fatal';
      continue;
    }
    // A raw stdout exception needs a server failure header. A standalone
    // stderr exception is weaker evidence than a structured fatal failure.
    if (previous === 'fatal' || (stream === 'stderr' && previous === null)) {
      const cause = text.replace(/^[ \t]*(?:Caused by: )?/, '');
      const candidate = exceptionCode(cause);
      record(candidate, at, previous === 'fatal' ? 3 : 1);
      if (candidate || wrapper.test(cause) || frame.test(text)) context[stream] = previous;
    }
  }
  return { code, seq, scanned: entries.length - start, partial };
}
