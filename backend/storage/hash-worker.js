// worker 线程：流式读取 + hash（绝不整文件入内存）。
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { workerData, parentPort } from 'node:worker_threads';

const { files, algo = 'sha256', chunkBytes = 1024 * 1024 } = workerData;
const results = [];
for (const file of files) {
  const hash = createHash(algo);
  const fd = fs.openSync(file.abs, 'r');
  const buf = Buffer.allocUnsafe(chunkBytes);
  let bytes = 0;
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, chunkBytes, null);
      if (n <= 0) break;
      hash.update(buf.subarray(0, n));
      bytes += n;
    }
  } finally {
    fs.closeSync(fd);
  }
  results.push({ path: file.rel, size: bytes, sha256: hash.digest('hex') });
}
parentPort.postMessage(results);
