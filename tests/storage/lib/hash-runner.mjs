// 哈希 runner：在独立子进程中按 shards 数量用 worker_threads 并行计算文件清单，
// 输出 JSON（wallMs / 吞吐 / 本进程峰值 RSS / 每文件 hash）。
// 单独进程运行是为了让 maxRSS 只反映该配置的峰值内存，便于比较并发度的内存代价。
import fs from 'node:fs';
import { Worker } from 'node:worker_threads';
import { createHash } from 'node:crypto';
import { hashFileSync } from './util.mjs';

const spec = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const { files, algo = 'sha256', shards = 1 } = spec;
const fileList = files.map((f) => ({ abs: f.abs, rel: f.rel }));
const t0 = performance.now();

async function runWorkers() {
  const perShard = Array.from({ length: shards }, () => []);
  fileList.forEach((f, i) => perShard[i % shards].push(f));
  const results = await Promise.all(
    perShard.map(
      (shardFiles) =>
        new Promise((resolve, reject) => {
          if (shardFiles.length === 0) return resolve([]);
          const w = new Worker(new URL('./hash-worker.mjs', import.meta.url), { workerData: { files: shardFiles, algo } });
          w.once('message', (m) => resolve(m));
          w.once('error', reject);
          w.once('exit', (code) => {
            if (code !== 0) reject(new Error(`worker exit ${code}`));
          });
        }),
    ),
  );
  return results.flat();
}

const results = shards <= 1
  ? fileList.map((f) => {
      const r = hashFileSync(f.abs, algo);
      return { rel: f.rel, abs: f.abs, size: r.bytes, hash: r.hash };
    })
  : await runWorkers();

const wallMs = performance.now() - t0;
const totalBytes = results.reduce((a, r) => a + r.size, 0);
// 清单 hash：与并发度无关，用于验证并行不改变结果。
const canonical = JSON.stringify(results.map((r) => ({ rel: r.rel, size: r.size, hash: r.hash })).sort((a, b) => (a.rel < b.rel ? -1 : 1)));
process.stdout.write(
  JSON.stringify({
    shards,
    algo,
    wallMs,
    totalBytes,
    mbPerSec: +(totalBytes / 1048576 / (wallMs / 1000)).toFixed(1),
    fileCount: results.length,
    manifestHash: createHash(algo).update(canonical).digest('hex'),
    maxRssKB: process.resourceUsage().maxRSS,
    results: results.map(({ rel, size, hash }) => ({ rel, size, hash })),
  }) + '\n',
);
