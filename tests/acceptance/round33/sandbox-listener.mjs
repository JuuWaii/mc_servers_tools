// Benign sandbox listener for parent lsof / non-loopback inbound challenge.
import net from 'node:net';
const port = Number(process.argv[2] ?? 36543);
const server = net.createServer((socket) => { socket.end('OK'); });
await new Promise((resolve, reject) => { server.once('error', reject); server.listen({ host: '127.0.0.1', port }, resolve); });
process.stdout.write('READY\n');
await new Promise((resolve) => process.stdin.once('data', resolve));
await new Promise((resolve) => server.close(resolve));
