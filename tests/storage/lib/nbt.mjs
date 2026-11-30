// 测试用 level.dat 写入器（产品读取器在 backend/storage/nbt.js，这里只保留 fixture 写入）。
// probes/tests 统一从本模块导入，避免读取逻辑重复实现。
import zlib from 'node:zlib';
import { TAG } from '../../../backend/storage/nbt.js';

export { TAG } from '../../../backend/storage/nbt.js';
export { parseNbt, parseLevelDat, getPath } from '../../../backend/storage/nbt.js';

function writePayload(type, value) {
  switch (type) {
    case TAG.Byte:
      return Buffer.from([value & 0xff]);
    case TAG.Short: {
      const b = Buffer.allocUnsafe(2);
      b.writeInt16BE(value);
      return b;
    }
    case TAG.Int: {
      const b = Buffer.allocUnsafe(4);
      b.writeInt32BE(value);
      return b;
    }
    case TAG.Long: {
      const b = Buffer.allocUnsafe(8);
      b.writeBigInt64BE(BigInt(value));
      return b;
    }
    case TAG.Float: {
      const b = Buffer.allocUnsafe(4);
      b.writeFloatBE(value);
      return b;
    }
    case TAG.Double: {
      const b = Buffer.allocUnsafe(8);
      b.writeDoubleBE(value);
      return b;
    }
    case TAG.String: {
      const s = Buffer.from(String(value), 'utf8');
      const b = Buffer.allocUnsafe(2 + s.length);
      b.writeUInt16BE(s.length, 0);
      s.copy(b, 2);
      return b;
    }
    case TAG.ByteArray: {
      const len = Buffer.allocUnsafe(4);
      len.writeInt32BE(value.length);
      return Buffer.concat([len, Buffer.from(value)]);
    }
    case TAG.List: {
      const head = Buffer.allocUnsafe(5);
      head.writeUInt8(value.type, 0);
      head.writeInt32BE(value.items.length, 1);
      return Buffer.concat([head, ...value.items.map((v) => writePayload(value.type, v))]);
    }
    case TAG.Compound: {
      const parts = [];
      for (const [k, tag] of Object.entries(value)) {
        const nb = Buffer.from(k, 'utf8');
        const head = Buffer.allocUnsafe(3 + nb.length);
        head.writeUInt8(tag.type, 0);
        head.writeUInt16BE(nb.length, 1);
        nb.copy(head, 3);
        parts.push(head, writePayload(tag.type, tag.value));
      }
      parts.push(Buffer.from([TAG.End]));
      return Buffer.concat(parts);
    }
    case TAG.IntArray: {
      const head = Buffer.allocUnsafe(4);
      head.writeInt32BE(value.length);
      const arr = Buffer.allocUnsafe(4 * value.length);
      value.forEach((v, i) => arr.writeInt32BE(v, i * 4));
      return Buffer.concat([head, arr]);
    }
    case TAG.LongArray: {
      const head = Buffer.allocUnsafe(4);
      head.writeInt32BE(value.length);
      const arr = Buffer.allocUnsafe(8 * value.length);
      value.forEach((v, i) => arr.writeBigInt64BE(BigInt(v), i * 8));
      return Buffer.concat([head, arr]);
    }
    default:
      throw new Error(`nbt: cannot write type ${type}`);
  }
}

export function serializeNbt(root) {
  const nb = Buffer.from(root.name || '', 'utf8');
  const head = Buffer.allocUnsafe(3 + nb.length);
  head.writeUInt8(TAG.Compound, 0);
  head.writeUInt16BE(nb.length, 1);
  nb.copy(head, 3);
  return Buffer.concat([head, writePayload(TAG.Compound, root.value)]);
}

export function gzipNbt(root) {
  return zlib.gzipSync(serializeNbt(root));
}

export function buildLevelDat({ levelName = '合成世界', dataVersion = 4189, seed = 1234567890123n, versionName = '1.21.4', lastPlayed = 1763000000000, generation = 0 } = {}) {
  return gzipNbt({
    name: '',
    value: {
      Data: {
        type: TAG.Compound,
        value: {
          DataVersion: { type: TAG.Int, value: dataVersion },
          LevelName: { type: TAG.String, value: levelName },
          RandomSeed: { type: TAG.Long, value: BigInt(seed) },
          LastPlayed: { type: TAG.Long, value: BigInt(lastPlayed) },
          Version: { type: TAG.Compound, value: { Name: { type: TAG.String, value: versionName }, Snapshot: { type: TAG.Byte, value: 0 } } },
          SpawnX: { type: TAG.Int, value: 0 },
          SpawnY: { type: TAG.Int, value: 64 },
          SpawnZ: { type: TAG.Int, value: 0 },
          TestGeneration: { type: TAG.Long, value: BigInt(generation) },
        },
      },
    },
  });
}
