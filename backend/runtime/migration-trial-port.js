import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { ERRORS } from '../core/errors.js';
import { isPortAvailable } from './isolation.js';

// A TCP probe alone leaves a multi-second gap while Java starts. Use the
// same-numbered, loopback-only UDP socket as a cross-process mutex. Scratch
// trials disable Query and only bind TCP. Never depend on a shared data root,
// a stale PID file or port sharing. Unrelated TCP users can still win a race.
async function claim(port) {
  const socket = createSocket({ type: 'udp4', reuseAddr: false });
  try {
    const ready = once(socket, 'listening');
    socket.bind({ address: '127.0.0.1', port, exclusive: true });
    await ready;
  } catch (error) {
    socket.close();
    if (error.code === 'EADDRINUSE') return null;
    throw error;
  }
  socket.unref();
  let closing;
  let running = false;
  let finished = false;
  function release() {
    finished = true;
    if (!running) closing ??= new Promise(resolve => socket.close(resolve));
    return closing;
  }
  function track(child) {
    running = true;
    child.once('close', () => {
      running = false;
      if (finished) release();
    });
  }
  return { port, track, release };
}

export async function reserveTrialPort() {
  for (let port = 40000; port < 40100; ++port) {
    const lease = await claim(port);
    if (!lease) continue;
    try {
      if (await isPortAvailable(port)) return lease;
    } catch (error) {
      await lease.release();
      throw error;
    }
    await lease.release();
  }
  throw ERRORS.CONFLICT('没有可用的独立试运行端口（40000-40099）');
}
