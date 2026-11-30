// 最小 NBT 读取器（level.dat 用）。只需读 Data compound 中的版本/名称/种子等字段，
// 不实现完整 NBT 库；写入仅测试 fixture 使用（tests/storage/lib/nbt.mjs 复用本读取器）。
// 安全上限：文件 <=64MiB、列表长度 <=8M，拒绝越界/尾随字节，避免坏档拖垮进程。
import zlib from 'node:zlib';

export const TAG = {
  End: 0,
  Byte: 1,
  Short: 2,
  Int: 3,
  Long: 4,
  Float: 5,
  Double: 6,
  ByteArray: 7,
  String: 8,
  List: 9,
  Compound: 10,
  IntArray: 11,
  LongArray: 12,
};

class Reader {
  constructor(buf) {
    this.buf = buf;
    this.pos = 0;
  }
  need(n) {
    if (this.pos + n > this.buf.length) throw new Error('nbt: unexpected EOF');
  }
  u8() {
    this.need(1);
    return this.buf[this.pos++];
  }
  i8() {
    return (this.u8() << 24) >> 24;
  }
  u16() {
    this.need(2);
    const v = this.buf.readUInt16BE(this.pos);
    this.pos += 2;
    return v;
  }
  i16() {
    return (this.u16() << 16) >> 16;
  }
  i32() {
    this.need(4);
    const v = this.buf.readInt32BE(this.pos);
    this.pos += 4;
    return v;
  }
  i64() {
    this.need(8);
    const v = this.buf.readBigInt64BE(this.pos);
    this.pos += 8;
    return v;
  }
  f32() {
    this.need(4);
    const v = this.buf.readFloatBE(this.pos);
    this.pos += 4;
    return v;
  }
  f64() {
    this.need(8);
    const v = this.buf.readDoubleBE(this.pos);
    this.pos += 8;
    return v;
  }
  str() {
    const len = this.u16();
    this.need(len);
    const v = this.buf.toString('utf8', this.pos, this.pos + len);
    this.pos += len;
    return v;
  }
  bytes(n) {
    this.need(n);
    const v = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return v;
  }
}

function readPayload(r, type) {
  switch (type) {
    case TAG.Byte:
      return r.i8();
    case TAG.Short:
      return r.i16();
    case TAG.Int:
      return r.i32();
    case TAG.Long:
      return r.i64();
    case TAG.Float:
      return r.f32();
    case TAG.Double:
      return r.f64();
    case TAG.ByteArray: {
      const n = r.i32();
      if (n < 0) throw new Error('nbt: negative ByteArray length');
      return Buffer.from(r.bytes(n));
    }
    case TAG.String:
      return r.str();
    case TAG.List: {
      const itemType = r.u8();
      const n = r.i32();
      if (n < 0) throw new Error('nbt: negative list length');
      if (n > 8 * 1024 * 1024) throw new Error('nbt: list too large');
      if (itemType === TAG.End && n > 0) throw new Error('nbt: list of End with items');
      const items = [];
      for (let i = 0; i < n; i++) items.push(readPayload(r, itemType));
      return { type: itemType, items };
    }
    case TAG.Compound: {
      const map = {};
      for (;;) {
        const t = r.u8();
        if (t === TAG.End) break;
        const name = r.str();
        map[name] = { type: t, value: readPayload(r, t) };
      }
      return map;
    }
    case TAG.IntArray: {
      const n = r.i32();
      if (n < 0) throw new Error('nbt: negative IntArray length');
      const arr = [];
      for (let i = 0; i < n; i++) arr.push(r.i32());
      return arr;
    }
    case TAG.LongArray: {
      const n = r.i32();
      if (n < 0) throw new Error('nbt: negative LongArray length');
      const arr = [];
      for (let i = 0; i < n; i++) arr.push(r.i64());
      return arr;
    }
    default:
      throw new Error(`nbt: unsupported tag type ${type}`);
  }
}

/** 解析未压缩 NBT 根（必须 Compound），拒绝尾随字节。 */
export function parseNbt(buf) {
  if (!Buffer.isBuffer(buf)) throw new TypeError('nbt: buffer required');
  if (buf.length > 64 * 1024 * 1024) throw new Error('nbt: file too large (>64MiB)');
  const r = new Reader(buf);
  const type = r.u8();
  if (type !== TAG.Compound) throw new Error(`nbt: root must be Compound, got ${type}`);
  const name = r.str();
  const value = readPayload(r, TAG.Compound);
  if (r.pos !== buf.length) throw new Error(`nbt: trailing bytes ${buf.length - r.pos}`);
  return { name, value };
}

/** level.dat：gzip 包裹的 NBT；兼容未压缩输入。 */
export function parseLevelDat(buffer) {
  let raw = buffer;
  if (buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b) raw = zlib.gunzipSync(buffer, { maxOutputLength: 64 * 1024 * 1024 });
  return parseNbt(raw);
}

/** 按路径取标签值，如 getPath(level, 'Data/LevelName')。 */
export function getPath(level, p) {
  let cur = { type: TAG.Compound, value: level.value };
  for (const seg of p.split('/')) {
    if (!cur || cur.type !== TAG.Compound) return undefined;
    cur = cur.value[seg];
    if (!cur) return undefined;
  }
  return cur.value;
}
