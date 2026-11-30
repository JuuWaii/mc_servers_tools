// worker_threads 哈希执行单元：流式读取 + SHA，绝不整文件载入内存。
import { parentPort, workerData } from 'node:worker_threads';
import { hashFileSync } from './util.mjs';

const { files, algo } = workerData;
const results = [];
for (const f of files) {
  const r = hashFileSync(f.abs, algo);
  results.push({ rel: f.rel, abs: f.abs, size: r.bytes, hash: r.hash });
}
parentPort.postMessage(results);
