// Minecraft Java Status exposes player counts without sending console commands.
// Only return validated counts from the supplied IPv4 loopback port.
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

function readCounts(packet) {
  const type = readVarInt(packet, 0);
  const text = type && readVarInt(packet, type.offset);
  if (!text || type.value !== 0 || text.offset + text.value !== packet.length) throw new Error('invalid status packet');
  const json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(packet.subarray(text.offset)));
  const online = json?.players?.online;
  const max = json?.players?.max;
  if (![online, max].every(n => Number.isInteger(n) && n >= 0 && n <= 0x7fffffff)) {
    throw new Error('status player counts unavailable');
  }
  return { online, max, reason: null };
}

export function queryMinecraftPlayerStatus(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return Promise.resolve(null);
  return new Promise(resolve => {
    const socket = createConnection({ host: HOST, port });
    const data = Buffer.alloc(MAX_PACKET + 5);
    let used = 0;
    const timer = setTimeout(() => finish(null), STATUS_QUERY_TIMEOUT_MS);
    function finish(result) {
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    }
    socket.on('error', () => finish(null));
    socket.on('close', () => finish(null));
    socket.once('connect', () => socket.write(statusRequest(port)));
    socket.on('data', chunk => {
      try {
        if (used + chunk.length > data.length) return finish(null);
        chunk.copy(data, used);
        used += chunk.length;
        const length = readVarInt(data.subarray(0, used), 0);
        if (!length) return;
        if (length.value < 2 || length.value > MAX_PACKET) return finish(null);
        const end = length.offset + length.value;
        if (used < end) return;
        return finish(readCounts(data.subarray(length.offset, end)));
      } catch {
        return finish(null);
      }
    });
  });
}
