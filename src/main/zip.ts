// Розпаковка ZIP-архівів (.zip, .jar) — для нативних бібліотек старих версій і Java 8.

import fsp from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";

interface Entry { method: number; compSize: number; localOffset: number }

export function openZip(buf: Buffer) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("not a zip archive");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = new Map<string, Entry>();
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("corrupt zip archive");
    const nameLen = buf.readUInt16LE(p + 28);
    entries.set(buf.toString("utf8", p + 46, p + 46 + nameLen), {
      method: buf.readUInt16LE(p + 10),
      compSize: buf.readUInt32LE(p + 20),
      localOffset: buf.readUInt32LE(p + 42),
    });
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  const read = (name: string): Buffer | null => {
    const e = entries.get(name);
    if (!e) return null;
    const lo = e.localOffset;
    if (buf.readUInt32LE(lo) !== 0x04034b50) throw new Error(`corrupt zip entry ${name}`);
    const start = lo + 30 + buf.readUInt16LE(lo + 26) + buf.readUInt16LE(lo + 28);
    const data = buf.subarray(start, start + e.compSize);
    if (e.method === 0) return Buffer.from(data);
    if (e.method === 8) return zlib.inflateRawSync(data);
    throw new Error(`unsupported zip compression ${e.method} (${name})`);
  };
  return { names: [...entries.keys()], read };
}

/** Розпакувати архів у папку; filter — які файли брати. Повертає список розпакованих файлів. */
export async function extractZip(buf: Buffer, destDir: string, filter: (name: string) => boolean = () => true) {
  const zip = openZip(buf);
  const root = path.resolve(destDir);
  const written: string[] = [];
  for (const name of zip.names) {
    if (name.endsWith("/") || !filter(name)) continue;
    const dest = path.resolve(root, name);
    if (!dest.startsWith(root + path.sep)) continue; // захист від «../» в архіві
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await fsp.writeFile(dest, zip.read(name)!);
    written.push(name);
  }
  return written;
}
