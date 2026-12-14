// Minecraft Java Status exposes player counts without sending console commands.
// Metrics keep their counts-only contract. The explicit join check also
// verifies the accepted socket before sending a byte and projects version data.
import { createConnection } from 'node:net';

const MAX_PACKET = 65535;
const HOST = '127.0.0.1';
const STATUS_QUERY_TIMEOUT_MS = 1000;

function readVarInt(buffer, offset) {
  let value = 0;
  for (let shift = 0; shift < 35; shift += 7) {
    if (offset >= buffer.length) return null;
    const byte = buffer[offset++];
    value += (byte & 127) * 2 ** shift;
    if ((byte & 128) === 0) return { value, offset };
  }
  throw new Error('invalid status varint');
}

function statusRequest(port) {
  const host = Buffer.from(HOST, 'ascii');
  const targetPort = Buffer.alloc(2);
  targetPort.writeUInt16BE(port);
  // Packet ID 0, protocol -1 (any advertised version), then next state 1.
  const body = Buffer.concat([
    Buffer.from([0, 255, 255, 255, 255, 15, host.length]), host, targetPort, Buffer.from([1]),
  ]);
  return Buffer.concat([Buffer.from([body.length]), body, Buffer.from([1, 0])]);
}

export function isReleaseVersion(name) {
  return typeof name === 'string' && /^(?:1|[2-9]\d)\.(?:0|[1-9]\d?)(?:\.[1-9]\d?)?$/.test(name);
}

function readStatus(packet, join) {
  const type = readVarInt(packet, 0);
  const text = type && readVarInt(packet, type.offset);
  if (!text || type.value !== 0 || text.offset + text.value !== packet.length) throw new Error('invalid status packet');
  const json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(packet.subarray(text.offset)));
  const online = json?.players?.online;
  const max = json?.players?.max;
  const counts = [online, max].every(n => Number.isInteger(n) && n >= 0 && n <= 0x7fffffff);
  if (!join) return counts ? { online, max, reason: null } : null;
  // Status names may be arbitrary plugin text. Only extract a whole release
  // number, never a substring of a decorated version range, URL or MOTD.
  const name = json?.version?.name;
  const release = typeof name === 'string' && name.length <= 32
    ? name.replace(/^(?:Paper|Purpur|Folia|Fabric|Vanilla) /, '') : null;
  const reportedVersion = isReleaseVersion(release) ? release : null;
  const id = json?.version?.protocol;
  const protocol = Number.isInteger(id) && id > 0 && id <= 0x7fffffff ? id : null;
  // A server may hide the entire player list. A well formed version block
  // still supplies status evidence in that case, without fabricating zeroes.
  if (!counts && !(reportedVersion && protocol)) return null;
  return { online: counts ? online : null, max: counts ? max : null, reportedVersion, protocol };
}

export function queryMinecraftPlayerStatus(port) {
  return query(port);
}

export function queryMinecraftJoinStatus(port, ownsPeer) {
  if (typeof ownsPeer !== 'function') return Promise.resolve(null);
  return query(port, ownsPeer);
}

function query(port, ownsPeer) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return Promise.resolve(null);
  return new Promise(resolve => {
    const socket = createConnection({ host: HOST, port });
    const data = Buffer.alloc(MAX_PACKET + 5);
    let used = 0;
    let sent = false;
    const timer = setTimeout(() => finish(null), STATUS_QUERY_TIMEOUT_MS);
    function finish(result) {
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    }
    socket.on('error', () => finish(null));
    socket.on('close', () => finish(null));
    socket.once('connect', async () => {
      try {
        if (ownsPeer && (socket.remoteAddress !== HOST || socket.remotePort !== port ||
            socket.localAddress !== HOST || !await ownsPeer(socket.localPort))) return finish(null);
        if (socket.destroyed) return;
        sent = true;
        socket.write(statusRequest(port));
      } catch { finish(null); }
    });
    socket.on('data', chunk => {
      try {
        if (!sent || used + chunk.length > data.length) return finish(null);
        chunk.copy(data, used);
        used += chunk.length;
        const length = readVarInt(data.subarray(0, used), 0);
        if (!length) return;
        if (length.value < 2 || length.value > MAX_PACKET) return finish(null);
        const end = length.offset + length.value;
        if (used < end) return;
        if (ownsPeer && used !== end) return finish(null);
        return finish(readStatus(data.subarray(length.offset, end), Boolean(ownsPeer)));
      } catch {
        return finish(null);
      }
    });
  });
}
