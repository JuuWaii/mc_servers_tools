// 模拟服务器（仅测试用假服务器，不是 Minecraft）：
// 持续把同一个"存档代次 generation"写入多个文件（世界文件、玩家数据、level 元数据），
// 用来实证两件事：
//   1) 服务器在写盘时直接 copy 得到的多文件集合可能跨文件不一致 → 不能当可靠备份；
//   2) save-off → save-all flush 确认 → 快照 → finally save-on 能消除该问题。
// 通过 IPC 模拟 console 协议：save-off / save-all-flush / save-on / stop / status。
import fs from 'node:fs';
import path from 'node:path';

const dir = process.argv[2];
fs.mkdirSync(dir, { recursive: true });
const FIXED = 256;
const files = [];
for (let i = 0; i < 12; i++) files.push(`世界-${String(i).padStart(2, '0')}.dat`);

let generation = 0;
let saving = true;
let timer = null;
let inFlight = null; // 当前写事务（异步；quiesce 必须等它完成才确认）
let pendingFsync = false;

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

const tmpFor = (f) => path.join(dir, f + '.tmp');

function writeAtomic(f, buf) {
  const tmp = tmpFor(f);
  try {
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, path.join(dir, f));
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* 已 rename */
    }
  }
}

function writeInPlace(f, buf) {
  const p = path.join(dir, f);
  const fd = fs.openSync(p, fs.existsSync(p) ? 'r+' : 'w+');
  try {
    fs.writeSync(fd, buf, 0, buf.length, 0);
    const st = fs.fstatSync(fd);
    if (st.size !== buf.length) fs.ftruncateSync(fd, buf.length);
  } finally {
    fs.closeSync(fd);
  }
}

function payload(f, gen) {
  const body = JSON.stringify({ file: f, generation: String(gen).padStart(10, '0') });
  return Buffer.from(body.padEnd(FIXED, ' '), 'utf8').subarray(0, FIXED);
}

/** 一次"存档写事务"：跨多个事件循环 turn 写多文件；quiesce 必须等待它完成。 */
async function writeCycle() {
  const gen = ++generation;
  for (const f of files) {
    writeInPlace(f, payload(f, gen));
    await nextTurn();
  }
  writeAtomic('level-元数据.json', payload('level-元数据.json', gen));
  await nextTurn();
  generation = gen;
  pendingFsync = true;
}

function schedule() {
  if (!saving || timer !== null || inFlight) return;
  inFlight = writeCycle()
    .catch((e) => process.send?.({ type: 'error', message: String(e) }))
    .finally(() => {
      inFlight = null;
      if (saving) timer = setTimeout(() => {
        timer = null;
        schedule();
      }, 2);
    });
}

/** 停止发起新写，并等待当前在途写事务真正完成（不是只停 timer 就确认）。 */
async function quiesceWrites() {
  saving = false;
  if (timer !== null) {
    clearTimeout(timer);
    timer = null;
  }
  if (inFlight) await inFlight;
  if (inFlight) await inFlight; // 二次确认（finally 链路上可能还有收尾）
}

function fsyncAll() {
  for (const f of ['level-元数据.json', ...files]) {
    const p = path.join(dir, f);
    if (!fs.existsSync(p)) continue;
    const fd = fs.openSync(p, 'r+');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }
  pendingFsync = false;
}

function reply(op, extra = {}) {
  process.send?.({ type: 'ack', op, generation, saving, pendingFsync, ...extra });
}

process.on('message', async (msg) => {
  if (!msg || typeof msg !== 'object') return;
  try {
    switch (msg.type) {
      case 'save-off': {
        await quiesceWrites(); // 等当前写事务完成后再确认
        fsyncAll();
        reply('save-off');
        break;
      }
      case 'save-all-flush': {
        if (inFlight) await inFlight;
        fsyncAll();
        reply('save-all-flush');
        break;
      }
      case 'save-on': {
        saving = true;
        schedule();
        reply('save-on');
        break;
      }
      case 'status': {
        reply('status');
        break;
      }
      case 'stop': {
        await quiesceWrites();
        fsyncAll();
        reply('stop');
        setTimeout(() => process.exit(0), 10);
        break;
      }
      default:
        process.send?.({ type: 'error', message: 'unknown command ' + msg.type });
    }
  } catch (e) {
    process.send?.({ type: 'error', message: String(e) });
  }
});

function start() {
  schedule();
}

// 预先建好文件，保证 copy 窗口内文件始终存在（模拟已存在的世界目录）
for (const f of files) writeInPlace(f, payload(f, 0));
writeAtomic('level-元数据.json', payload('level-元数据.json', 0));
start();
process.send?.({ type: 'ready', generation });
// 父进程退出/被杀时自动退出，避免测试留下孤儿写盘进程
process.on('disconnect', () => process.exit(0));
