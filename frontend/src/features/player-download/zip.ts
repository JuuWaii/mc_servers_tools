// Stored ZIP32, the same fixed timestamp and header layout as the exporter.
// Bodies are immutable Blobs kept privately by the batch. No JAR parsing,
// recompression or second batch-sized ArrayBuffer is needed to save them.
export interface StoredJar {
  project: string;
  version: string;
  crc: number;
  blob: Blob;
}

const table = Uint32Array.from({ length: 256 }, (_, byte) => {
  let crc = byte;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  return crc;
});

export function updateCrc(previous: number, chunk: Uint8Array) {
  let crc = previous ^ 0xffffffff;
  for (let i = 0; i < chunk.length; i++) crc = table[(crc ^ chunk[i]!) & 255]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export function jarZip(verified: readonly StoredJar[]): Blob {
  const parts: BlobPart[] = [], directory: BlobPart[] = [];
  const encoder = new TextEncoder();
  const paths = new Set<string>();
  let offset = 0, centralSize = 0;
  for (const { project, version, crc, blob } of verified) {
    const path = "mods/" + project + "-" + version + ".jar";
    if (!/^mods\/[a-zA-Z0-9]{8}-[a-zA-Z0-9]{8}\.jar$/.test(path) || paths.has(path.toLowerCase())) {
      throw new Error("模组路径无效或重复。");
    }
    paths.add(path.toLowerCase());
    const name = encoder.encode(path);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(12, 0x21, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, blob.size, true);
    local.setUint32(22, blob.size, true);
    local.setUint16(26, name.length, true);
    const central = new DataView(new ArrayBuffer(46));
    central.setUint32(0, 0x02014b50, true);
    central.setUint16(4, 20, true);
    new Uint8Array(central.buffer).set(new Uint8Array(local.buffer, 4), 6);
    central.setUint32(42, offset, true);
    parts.push(local.buffer, name, blob);
    directory.push(central.buffer, name);
    offset += local.byteLength + name.length + blob.size;
    centralSize += central.byteLength + name.length;
  }
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, verified.length, true);
  end.setUint16(10, verified.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...directory, end.buffer], { type: "application/zip" });
}
