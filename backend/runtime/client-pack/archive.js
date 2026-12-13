import { crc32 } from 'node:zlib';
import { createHash } from 'node:crypto';
import { MRPACK_INDEX } from '../../imports/mrpack.mjs';

// A deterministic ZIP with exactly one stored entry. No source paths, file
// timestamps, server binaries, overrides or extra fields enter the archive.
export function clientArchive(dependencies, files) {
  const versionId = createHash('sha256').update(JSON.stringify({ dependencies, files })).digest('hex');
  const index = {
    formatVersion: 1, game: 'minecraft', name: 'BlockIsle ' + dependencies.minecraft,
    versionId, dependencies, files,
  };
  const data = Buffer.from(JSON.stringify(index));
  const name = Buffer.from(MRPACK_INDEX);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x21, 12); // 1980-01-01, first DOS date
  local.writeUInt32LE(crc32(data), 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50);
  central.writeUInt16LE(20, 4);
  local.copy(central, 6, 4);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + name.length, 12);
  end.writeUInt32LE(local.length + name.length + data.length, 16);
  return { versionId, archive: Buffer.concat([local, name, data, central, name, end]) };
}
