// Стандартні скіни (Стів — класична модель, Алекс — тонка) для перегляду в лаунчері,
// коли гравець ще не завантажив свій скін.
//
// Текстури НЕ входять у лаунчер: беремо їх із файлу гри Minecraft (client .jar),
// який лаунчер уже завантажив гравцю з серверів Mojang.

import fsp from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { paths } from "./config";

const ENTRIES = {
  classic: "assets/minecraft/textures/entity/player/wide/steve.png",
  slim: "assets/minecraft/textures/entity/player/slim/alex.png",
} as const;

/** Прочитати один файл із .jar (це звичайний ZIP-архів) */
export function readZipEntry(zip: Buffer, name: string): Buffer | null {
  // Кінець центрального каталогу (EOCD) — у кінці файлу
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 65557); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;
  const count = zip.readUInt16LE(eocd + 10);
  let p = zip.readUInt32LE(eocd + 16);
  for (let n = 0; n < count && p + 46 <= zip.length; n++) {
    if (zip.readUInt32LE(p) !== 0x02014b50) return null;
    const method = zip.readUInt16LE(p + 10);
    const compSize = zip.readUInt32LE(p + 20);
    const nameLen = zip.readUInt16LE(p + 28);
    const extraLen = zip.readUInt16LE(p + 30);
    const commentLen = zip.readUInt16LE(p + 32);
    const localOffset = zip.readUInt32LE(p + 42);
    const entryName = zip.toString("utf8", p + 46, p + 46 + nameLen);
    if (entryName === name) {
      if (zip.readUInt32LE(localOffset) !== 0x04034b50) return null;
      const start = localOffset + 30 + zip.readUInt16LE(localOffset + 26) + zip.readUInt16LE(localOffset + 28);
      const data = zip.subarray(start, start + compSize);
      if (method === 0) return Buffer.from(data);
      if (method === 8) return zlib.inflateRawSync(data);
      return null;
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}

let cache: { classic: string | null; slim: string | null } | null = null;

/** Стандартні скіни як data:URL (null — гру ще не завантажено) */
export async function getDefaultSkins(): Promise<{ classic: string | null; slim: string | null }> {
  if (cache?.classic && cache.slim) return cache;
  const result = { classic: null as string | null, slim: null as string | null };
  let versions: string[] = [];
  try {
    versions = await fsp.readdir(paths().versions);
  } catch {
    return result;
  }
  // Беремо найновішу встановлену версію гри (сучасні версії мають і Стіва, і Алекс)
  for (const v of versions.sort().reverse()) {
    try {
      const jar = await fsp.readFile(path.join(paths().versions, v, `${v}.jar`));
      for (const model of ["classic", "slim"] as const) {
        const png = readZipEntry(jar, ENTRIES[model]);
        if (png && !result[model]) result[model] = `data:image/png;base64,${png.toString("base64")}`;
      }
      if (result.classic && result.slim) break;
    } catch {
      /* у цій папці немає .jar гри — пробуємо наступну */
    }
  }
  cache = result;
  return result;
}
