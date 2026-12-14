import { ApiError, ERRORS } from '../core/errors.js';
import { isReleaseVersion, queryMinecraftJoinStatus } from './minecraft-player-status.js';

const STARTUP_MS = 120_000;
const busy = () => new ApiError('JOIN_CHECK_BUSY', '正在检查连接，请稍后再试。', { status: 429 });
const changed = () => ERRORS.CONFLICT('服务器进程或设置已变化，请重新检查。');

function result(instance, status, listenerOwned = false, sample = null) {
  const port = instance.port;
  const version = instance.mcVersion;
  const gameVersion = typeof version === 'string' && /^\d{1,2}\.\d{1,2}(?:\.\d{1,2})?$/.test(version) ? version : null;
  const reportedVersion = sample?.reportedVersion ?? null;
  // This compares two advertised releases, never a client's compatibility.
  // Do not infer a version from the protocol number or a decorated range.
  if (status === 'ready' && sample.protocol && reportedVersion && isReleaseVersion(gameVersion) && gameVersion !== reportedVersion) {
    status = 'version-mismatch';
  }
  return {
    status, port: Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null, listenerOwned,
    online: sample?.online ?? null, max: sample?.max ?? null, gameVersion, reportedVersion,
    protocol: sample?.protocol ?? null, sampledAtMs: Date.now(),
  };
}

// One bounded, explicit sample per live child. Never carry a successful
// answer across clicks, process generations or a daemon restart.
export class JoinChecks {
  #active = 0;
  #samples = new WeakMap();

  constructor(manager, ownsSocket) {
    this.manager = manager;
    this.ownsSocket = ownsSocket;
  }

  #observe(id) {
    const manager = this.manager;
    const instance = manager.instances.get(id);
    if (!instance || instance.deletedAtMs != null) throw ERRORS.INSTANCE_NOT_FOUND();
    const rec = manager.children.get(id);
    const row = manager.db.prepare(
      'SELECT pid, start_token, proc_start_text, started_at_ms, boot_epoch FROM instance_process WHERE instance_id=?'
    ).get(id);
    const absent = status => ({ answer: result(instance, status) });
    if (instance.state === 'stopping' || rec?.stopping) return absent('stopping');
    if (!rec && !row) {
      if (instance.state === 'starting') return absent('starting');
      return absent(['running', 'unknown'].includes(instance.state) ? 'unowned' : 'stopped');
    }
    // No PID discovery or recovery here. Even a live database row alone
    // does not authorize a TCP connection to a port after daemon restart.
    if (!rec || !row || instance.state !== 'running' ||
        rec.child.exitCode !== null || rec.child.signalCode !== null ||
        !rec.procStartText || rec.procStartText !== row.proc_start_text ||
        rec.child.pid !== row.pid || !rec.startToken || rec.startToken !== row.start_token ||
        rec.startedAtMs !== row.started_at_ms || row.boot_epoch !== String(manager.bootEpoch) ||
        rec.rootDir !== instance.rootDir || rec.gameVersion !== instance.mcVersion ||
        rec.listenPort !== instance.port || !Number.isInteger(instance.port) || instance.port < 1 || instance.port > 65535) {
      return absent('unowned');
    }
    return { instance, rec };
  }

  async check(id, authorized) {
    if (!authorized()) throw ERRORS.FORBIDDEN();
    const { answer, instance, rec } = this.#observe(id);
    if (answer) return answer;
    let sample = this.#samples.get(rec);
    if (!sample?.pending) {
      if (this.#active >= 4 || (sample && performance.now() - sample.finished < 1000)) throw busy();
      this.#active++;
      sample = { readers: 0 };
      this.#samples.set(rec, sample);
      sample.pending = this.#probe(instance, rec, authorized).finally(() => {
        this.#active--;
        sample.finished = performance.now();
        sample.pending = null;
      });
    }
    if (sample.readers >= 16) throw busy();
    sample.readers++;
    const response = await sample.pending;
    if (!authorized()) throw ERRORS.FORBIDDEN();
    this.#same(instance, rec);
    return response;
  }

  #same(instance, rec) {
    const current = this.#observe(instance.id);
    if (current.rec !== rec || current.instance.port !== instance.port ||
        current.instance.mcVersion !== instance.mcVersion) throw changed();
  }

  async #probe(instance, rec, authorized) {
    const owned = async (peerPort = null) => {
      const ok = await this.ownsSocket(rec, peerPort);
      if (!authorized()) throw ERRORS.FORBIDDEN();
      this.#same(instance, rec);
      return ok;
    };
    const starting = () => !rec.joinReady && performance.now() - rec.spawnedAt < STARTUP_MS;
    if (!await owned()) return result(instance, starting() ? 'starting' : 'unowned');
    if (rec.statusDisabled) return result(instance, 'disabled', true);

    // A listener could have been replaced between the first lsof and TCP
    // connect. Verify the server end of this exact loopback tuple before
    // sending the handshake. A failed proof can never produce player data.
    let peerFailed = false;
    const sample = await queryMinecraftJoinStatus(instance.port, async peer => {
      const ok = Number.isInteger(peer) && await owned(peer);
      peerFailed = !ok;
      return ok;
    });
    if (!await owned() || peerFailed) {
      // LISTEN can precede the JVM's first accept. During that gap the
      // kernel can complete connect() without exposing an accepted socket
      // in the child. No proof means no handshake and no player data.
      // Always flag a lost listener if a response was already received.
      return result(instance, !sample && starting() ? 'starting' : 'unowned');
    }
    if (!sample) return result(instance, starting() ? 'starting' : 'unresponsive', true);
    rec.joinReady = true;
    return result(instance, 'ready', true, sample);
  }
}
