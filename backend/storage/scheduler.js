// 有界存储作业调度器：全局并发上限 + 同一实例串行 + 优先级；不自己 setInterval 扫盘。
// runtime 负责按需调用 tick()/submit()，storage 不做后台全量扫描。
import { uuidv7 } from '../core/ids.js';

export class StorageScheduler {
  constructor({ maxConcurrent = 2, events = null, uuid = uuidv7, now = Date.now } = {}) {
    this.maxConcurrent = Math.max(1, Math.floor(maxConcurrent));
    this.events = events;
    this.uuid = uuid;
    this.now = now;
    this.queue = [];
    this.running = new Map(); // jobId -> job
    this.seq = 0;
    this.paused = false;
  }

  /**
   * @param {{instanceId: string, kind?: string, priority?: number, run: Function}} job
   * @returns {{id: string, promise: Promise}}
   */
  submit({ instanceId, kind = 'snapshot', priority = 0, run }) {
    const id = this.uuid();
    const record = { id, instanceId, kind, priority: Number(priority) || 0, seq: ++this.seq, run, state: 'queued', submittedAtMs: this.now() };
    this.queue.push(record);
    this.events?.publish?.('storage.scheduler.queued', { jobId: id, kind, instanceId }, { instanceId });
    const promise = new Promise((resolve, reject) => {
      record.resolve = resolve;
      record.reject = reject;
    });
    this.pump();
    return { id, promise };
  }

  pump() {
    if (this.paused) return;
    this.queue.sort((a, b) => b.priority - a.priority || a.seq - b.seq);
    while (this.running.size < this.maxConcurrent) {
      const idx = this.queue.findIndex((job) => ![...this.running.values()].some((r) => r.instanceId === job.instanceId));
      if (idx === -1) break;
      const [job] = this.queue.splice(idx, 1);
      job.state = 'running';
      job.startedAtMs = this.now();
      this.running.set(job.id, job);
      this.events?.publish?.('storage.scheduler.started', { jobId: job.id, kind: job.kind }, { instanceId: job.instanceId });
      Promise.resolve()
        .then(() => job.run())
        .then(
          (value) => {
            job.state = 'done';
            job.resolve(value);
            this.events?.publish?.('storage.scheduler.finished', { jobId: job.id, state: 'done' }, { instanceId: job.instanceId });
          },
          (error) => {
            job.state = 'failed';
            job.reject(error);
            this.events?.publish?.('storage.scheduler.finished', { jobId: job.id, state: 'failed', error: { code: error?.code ?? 'STORAGE_SCHEDULER_ERROR', message: String(error?.message ?? error) } }, { instanceId: job.instanceId });
          },
        )
        .finally(() => {
          this.running.delete(job.id);
          this.pump();
        });
    }
  }

  pause() {
    this.paused = true;
  }

  resume() {
    this.paused = false;
    this.pump();
  }

  stats() {
    return {
      maxConcurrent: this.maxConcurrent,
      running: this.running.size,
      queued: this.queue.length,
      paused: this.paused,
      instancesRunning: [...new Set([...this.running.values()].map((j) => j.instanceId))],
    };
  }

  /** 测试/关闭用：等待队列与运行中的作业全部结束（或抛错）。 */
  async idle() {
    while (this.running.size > 0 || this.queue.length > 0) {
      if (this.running.size === 0 && this.queue.length > 0 && this.paused) break;
      this.pump();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
}
