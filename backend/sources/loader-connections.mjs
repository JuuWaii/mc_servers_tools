import { Agent } from 'node:https';
import { checkServerIdentity } from 'node:tls';
import { USER_AGENT } from './catalog.mjs';
import { isPublicAddress, pinnedHttpsRequest, SourcePolicyError } from './http.mjs';
import { MIN_RANGE_BYTES } from './transfer-checkpoint.mjs';

const repositories = new Set(['maven.minecraftforge.net', 'maven.neoforged.net', 'libraries.minecraft.net']);

function reusable(socket, host, address) {
  if (socket.destroyed || !socket.encrypted || !socket.authorized || socket.remotePort !== 443 ||
      socket.remoteAddress !== address || socket.servername !== host) return false;
  // A pooled connection does not repeat the handshake. Check its authenticated
  // peer identity and certificate validity again before handing it to Node.
  const leaf = socket.getPeerCertificate(true);
  if (!leaf?.raw || checkServerIdentity(host, leaf)) return false;
  const now = Date.now();
  const seen = new Set();
  for (let cert = leaf; cert && !seen.has(cert); cert = cert.issuerCertificate) {
    if (!(Date.parse(cert.valid_from) <= now && now <= Date.parse(cert.valid_to))) return false;
    seen.add(cert);
  }
  return true;
}

// A short-lived scope for a single serial dependency plan. Each Agent belongs
// to one HTTPS origin and one DNS pin. Never use Node's global Agent or its
// TLS session cache, and never queue requests behind a previous DNS decision.
class PlanConnections {
  #urls;
  #hosts;
  #peers = new Map();

  constructor(urls, hosts) {
    this.#urls = new Set(urls.filter(Boolean));
    this.#hosts = hosts;
  }

  // No affinity after a close or failed connection. agentFor still checks
  // the exact request, peer address, port, SNI and certificate before reuse.
  idleAddress(host) {
    const peer = this.#peers.get(host);
    if (peer && Object.values(peer.agent.freeSockets).some(group => group.some(socket => !socket.destroyed))) {
      return peer.address;
    }
  }

  agentFor(url, address, method, headers, body, userAgent) {
    const host = url.hostname;
    if (!this.#urls.has(url.href) || !this.#hosts.has(host) || url.protocol !== 'https:' || url.port ||
        url.username || url.password || url.search || url.hash || !isPublicAddress(address) ||
        method !== 'GET' || body !== undefined || userAgent !== USER_AGENT ||
        Object.keys(headers).some(key => key !== 'range' || !/^bytes=\d+-\d*$/.test(headers[key]))) {
      throw new SourcePolicyError('URL_NOT_ALLOWED', '依赖请求与固定清单不一致');
    }
    const peer = this.#peers.get(host);
    if (peer) {
      const { agent } = peer;
      if (peer.address === address && !Object.values(agent.sockets).some(group => group.length) &&
          Object.values(agent.freeSockets).flat().every(socket => reusable(socket, host, address))) {
        return agent;
      }
      agent.destroy();
    }
    const agent = new Agent({
      keepAlive: true, maxSockets: 1, maxFreeSockets: 1, maxCachedSessions: 0, rejectUnauthorized: true,
    });
    agent.on('free', socket => socket.setTimeout(5000));
    this.#peers.set(host, { address, agent });
    return agent;
  }

  close() {
    this.#urls.clear();
    for (const { agent } of this.#peers.values()) agent.destroy();
    this.#peers.clear();
  }
}

export class LoaderConnections extends PlanConnections {
  constructor(entries) {
    super(entries.map(entry => entry.url), repositories);
  }
}

// Restrict reuse to public, individually pinned small files. Requests with a
// query, another origin or a range worker retain the regular isolated transport.
const cdn = new Set(['cdn.modrinth.com']);
export function smallFileUrl(file) {
  if (!Number.isSafeInteger(file.size) || file.size <= 0 || file.size >= MIN_RANGE_BYTES ||
      typeof file.sha512 !== 'string' || !/^[a-f0-9]{128}$/i.test(file.sha512)) return null;
  const raw = file.downloads?.[0];
  if (typeof raw !== 'string' || !raw.startsWith('https://cdn.modrinth.com/data/') ||
      raw.includes('?') || raw.includes('#') || !URL.canParse(raw)) return null;
  const parsed = new URL(raw);
  return parsed.href === raw && cdn.has(parsed.hostname) ? raw : null;
}

export class PackConnections extends PlanConnections {
  constructor(files) {
    super(files.map(smallFileUrl), cdn);
  }

  requestFor(file) {
    const direct = smallFileUrl(file);
    if (!direct) return undefined;
    // A redirect is still validated by safeGet and pinnedHttpsRequest. It
    // cannot borrow a connection, even if it leads to a different planned JAR.
    return (url, request) => pinnedHttpsRequest(url,
      url === direct ? { ...request, connectionPool: this } : request);
  }
}
