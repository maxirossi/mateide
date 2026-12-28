// A minimal ZIP writer (deflate, UTF-8 names), so exporting evidence needs no dependency and no external program.
import { deflateRawSync, inflateRawSync } from "node:zlib";

const TABLE = Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
const crc32 = (data: Buffer) => {
  let c = 0xffffffff;
  for (const byte of data) c = TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

export function zip(files: { name: string; data: Buffer | string }[], at = new Date()): Buffer {
  const time = (at.getHours() << 11) | (at.getMinutes() << 5) | (at.getSeconds() >> 1);
  const date = ((at.getFullYear() - 1980) << 9) | ((at.getMonth() + 1) << 5) | at.getDate();
  const parts: Buffer[] = [];
  const index: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const data = typeof f.data === "string" ? Buffer.from(f.data) : f.data;
    const name = Buffer.from(f.name);
    const packed = deflateRawSync(data);
    const common = Buffer.alloc(26); // version, flags, method, time, date, crc, sizes, name length, extra length
    [20, 0x800, 8, time, date].forEach((v, i) => common.writeUInt16LE(v, i * 2));
    common.writeUInt32LE(crc32(data), 10);
    common.writeUInt32LE(packed.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(name.length, 22);
    const local = Buffer.concat([Buffer.from("PK\x03\x04", "latin1"), common, name, packed]);
    const entry = Buffer.alloc(14); // comment length, disk, attributes, offset
    entry.writeUInt32LE(offset, 10);
    index.push(Buffer.concat([Buffer.from("PK\x01\x02\x14\x00", "latin1"), common, entry, name]));
    parts.push(local);
    offset += local.length;
  }
  const directory = Buffer.concat(index);
  const end = Buffer.alloc(18);
  [0, 0, files.length, files.length].forEach((v, i) => end.writeUInt16LE(v, i * 2));
  end.writeUInt32LE(directory.length, 8);
  end.writeUInt32LE(offset, 12);
  return Buffer.concat([...parts, directory, Buffer.from("PK\x05\x06", "latin1"), end]);
}

/** Reads back what zip() wrote. Used to check an export. */
export function unzip(buffer: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  for (let at = 0; buffer.readUInt32LE(at) === 0x04034b50; ) {
    const packed = buffer.readUInt32LE(at + 18);
    const name = buffer.readUInt16LE(at + 26);
    const from = at + 30 + name + buffer.readUInt16LE(at + 28);
    out.set(buffer.toString("utf8", at + 30, at + 30 + name), inflateRawSync(buffer.subarray(from, from + packed)).toString());
    at = from + packed;
  }
  return out;
}
