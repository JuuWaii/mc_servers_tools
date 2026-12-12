import { randomBytes } from 'node:crypto';
import { managedLoaderSpec } from './managed-loader-spec.js';

// Called only after launch verification. A flush receipt does not attest a
// consistent online snapshot. Its separate SHA and runtime gates still apply.
export function saveFormatFor(instance, verified) {
  if (instance.mcVersion !== '26.3' || verified.receipt.gameVersion !== instance.mcVersion) return null;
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
const BEGIN = 'System chat: Saving the game (this may take a moment!)';
const SAVED = 'System chat: Saved the game';
const FAILED = /\b(?:(?:failed to|could not|couldn't) (?:save|flush|write)|sav(?:ing|e)(?: the game)? failed|(?:error|exception) (?:while )?(?:saving|flushing))\b/i;
const WARNING = /^\[\d{2}:\d{2}:\d{2}\] \[[^\]]+\/(?:WARN|ERROR|FATAL)\]/;

function serverMessage(format, text) {
  if (format === 'vanilla') return VANILLA.exec(text)?.[1];
  if (format === 'loader') return LOADER.exec(text)?.[1];
}

export function isSaveReady(format, text) {
  const message = serverMessage(format, text) ?? (format === 'loader' ? DEDICATED.exec(text)?.[1] : null);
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
    if (this.#stage === 'barrier') {
      if (!truncated && message === 'System chat: Unknown function ' + this.#marker) this.#stage = 'begin';
      return;
    }
    const diagnostic = (message && !message.startsWith('<')) || WARNING.test(text);
    if (truncated || (diagnostic && FAILED.test(text))) {
      this.#stage = 'failed';
      return;
    }
    if (!message?.startsWith('System chat: ') || this.confirmed) return;
    if (this.#stage === 'begin' && message === BEGIN) this.#stage = 'saving';
    else if (this.#stage === 'saving' && message === SAVED) {
      this.#receipt = text;
      this.#stage = 'confirmed';
    } else this.#stage = 'failed';
  }
}
