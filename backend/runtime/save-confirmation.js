import { randomBytes } from 'node:crypto';
import { installedLoaderSpec, managedLoaderSpec } from './managed-loader-spec.js';

// Folia 1.21.4 build 6 has no save-all command. Never infer this
// restriction or its shutdown protocol from a family or version alone.
const FOLIA_SHA256 = 'dcf2333211c1468c8eddc482bc8549600818cc661a709124a79c752f8fa2ac3a';
export const FOLIA_SHUTDOWN = 'folia-shutdown-only';

export function hasFoliaShutdownReceipt(instance, receipt) {
  return instance.core === 'folia' && instance.mcVersion === '1.21.4'
    && receipt?.provider === 'folia' && receipt.gameVersion === instance.mcVersion
    && receipt.artifactSha256 === FOLIA_SHA256;
}

// Called only after launch verification. A flush receipt does not attest a
// consistent online snapshot. Its separate SHA and runtime gates still apply.
export function saveFormatFor(instance, verified) {
  if (hasFoliaShutdownReceipt(instance, verified.receipt) && verified.jarSha256 === 'sha256:' + FOLIA_SHA256) {
    return FOLIA_SHUTDOWN;
  }
  if (verified.receipt.gameVersion !== instance.mcVersion) return null;
  if (instance.mcVersion !== '26.3') {
    const spec = verified.loader && installedLoaderSpec(instance, verified.receipt);
    // These two MinecraftServer versions omit the "System chat: " prefix.
    // Do not infer a log dialect from an installer family or an arbitrary mod.
    if (spec?.bootstrap === 'modlauncher' && spec.javaMajor === verified.loader.javaMajor &&
        ((spec.source === 'forge' && spec.gameVersion === '1.20.1' && spec.build === '47.4.28') ||
         (spec.source === 'neoforge' && spec.gameVersion === '1.21.1' && spec.build === '21.1.268'))) return 'classic-loader';
    return null;
  }
  const source = verified.receipt.provider;
  if (source === 'mojang' && instance.core === 'vanilla' && !verified.loader && !instance.loader) return 'vanilla';
  const supported = (source === 'forge' && instance.loaderVersion === '66.1.8')
    || (source === 'neoforge' && instance.loaderVersion === '26.3.0.109');
  if (supported && verified.loader
      && instance.core === source && instance.loader === source
      && managedLoaderSpec(source, instance.mcVersion, instance.loaderVersion)) return 'loader';
  return null;
}

const VANILLA = /^\[\d{2}:\d{2}:\d{2}\] \[Server thread\/INFO\]: (.+)$/;
const LOADER = /^\[\d{2}:\d{2}:\d{2}\] \[Server thread\/INFO\] \[minecraft\/MinecraftServer\]: (.+)$/;
const DEDICATED = /^\[\d{2}:\d{2}:\d{2}\] \[Server thread\/INFO\] \[minecraft\/DedicatedServer\]: (.+)$/;
const READY = /^Done \(\d+(?:\.\d+)?s\)! For help, type "help"$/;
const BEGIN = 'Saving the game (this may take a moment!)';
const SAVED = 'Saved the game';
const FAILED = /\b(?:(?:failed to|could not|couldn't) (?:save|flush|write)|sav(?:ing|e)(?: the game)? failed|(?:error|exception) (?:while )?(?:saving|flushing))\b/i;
const WARNING = /^\[\d{2}:\d{2}:\d{2}\] \[[^\]]+\/(?:WARN|ERROR|FATAL)\]/;

function serverMessage(format, text) {
  if (format === 'vanilla') return VANILLA.exec(text)?.[1];
  if (format === 'loader' || format === 'classic-loader') return LOADER.exec(text)?.[1];
}

export function isSaveReady(format, text) {
  const message = serverMessage(format, text) ?? (format === 'loader' || format === 'classic-loader' ? DEDICATED.exec(text)?.[1] : null);
  return Boolean(message && READY.test(message));
}

// One proof per request, owned by one observed child. Queue a fresh missing
// function and the flush in a single stdin write. Never scan historical logs.
export class SaveConfirmation {
  #marker = 'mc001:save_' + randomBytes(16).toString('hex');
  #stage = 'barrier';
  #discard;
  #receipt;

  constructor(format, pendingLine = false) {
    this.format = format;
    this.#discard = pendingLine;
  }

  get commands() { return 'function ' + this.#marker + '\nsave-all flush\n'; }
  get confirmed() { return this.#stage === 'confirmed'; }
  get receipt() { return this.confirmed ? this.#receipt : null; }
  get failed() { return this.#stage === 'failed'; }

  observe({ text, truncated }) {
    // The first framed line may have started before this request.
    if (this.#discard) { this.#discard = false; return; }
    if (this.failed) return;
    const message = serverMessage(this.format, text);
    const classic = this.format === 'classic-loader';
    const prefix = classic ? '' : 'System chat: ';
    if (this.#stage === 'barrier') {
      if (!truncated && message === prefix + 'Unknown function ' + this.#marker) this.#stage = 'begin';
      return;
    }
    const diagnostic = (message && !message.startsWith('<')) || WARNING.test(text);
    if (truncated || (diagnostic && FAILED.test(text))) {
      this.#stage = 'failed';
      return;
    }
    if (!message?.startsWith(prefix) || this.confirmed) return;
    // Only the chunk progress reports can intervene in the old protocol.
    if (classic && this.#stage === 'saving' &&
        /^ThreadedAnvilChunkStorage(?: \(.+\): All chunks|: All dimensions) are saved$/.test(message)) return;
    if (this.#stage === 'begin' && message === prefix + BEGIN) this.#stage = 'saving';
    else if (this.#stage === 'saving' && message === prefix + SAVED) {
      this.#receipt = text;
      this.#stage = 'confirmed';
    } else this.#stage = 'failed';
  }
}

const FOLIA_STEPS = [
  '[RegionShutdownThread] Scheduler halted',
  '[RegionShutdownThread] Saved all worlds',
  '[RegionShutdownThread] Saved all player data',
  'Waiting for I/O tasks to complete...',
  'All I/O tasks to complete',
];
// Only the first three messages include the region thread label.
const FOLIA_INFO = /^\[\d{2}:\d{2}:\d{2} INFO\]: (.+)$/;

// Observe only the stop request's live stdout. Folia's separate region
// shutdown thread finishes world and player writes before draining I/O.
export class FoliaShutdownConfirmation {
  #step = 0;
  #discard;

  constructor(pendingLine = false) {
    this.#discard = pendingLine;
  }

  get confirmed() { return this.#step === FOLIA_STEPS.length; }

  observe({ text, truncated }) {
    if (this.#discard) { this.#discard = false; return; }
    if (this.#step < 0) return;
    const message = FOLIA_INFO.exec(text)?.[1];
    if (truncated || /^\[\d{2}:\d{2}:\d{2} (?:ERROR|FATAL)\]:/.test(text)
        || ((message?.startsWith('[RegionShutdownThread] ') || /^\[\d{2}:\d{2}:\d{2} WARN\]:/.test(text)) && FAILED.test(text))) {
      this.#step = -1;
      return;
    }
    const step = FOLIA_STEPS.indexOf(message);
    if (step !== -1) this.#step = step === this.#step ? step + 1 : -1;
  }
}
