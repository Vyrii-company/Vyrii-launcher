// Список серверів у грі («Мережева гра»): лаунчер додає туди сервер Vyrii першим,
// щоб гравцю не треба було вводити адресу вручну. Сервери, які гравець додав сам, лишаються.
//
// Файл servers.dat — це NBT без стиснення:
//   { "servers": [ { "name": "...", "ip": "...", (icon, acceptTextures…) }, ... ] }

import fsp from "node:fs/promises";
import path from "node:path";

// ── Мінімальний NBT (читання й запис усіх типів, щоб не загубити чужі дані) ─

type Tag =
  | { t: 1; v: number } | { t: 2; v: number } | { t: 3; v: number } | { t: 4; v: bigint }
  | { t: 5; v: number } | { t: 6; v: number } | { t: 7; v: Buffer } | { t: 8; v: string }
  | { t: 9; item: number; v: Tag[] } | { t: 10; v: Map<string, Tag> }
  | { t: 11; v: Int32Array } | { t: 12; v: BigInt64Array };

/** Рядок у «модифікованому UTF-8» Java */
function decodeMUtf8(buf: Buffer): string {
  let out = "";
  for (let i = 0; i < buf.length; ) {
    const a = buf[i++];
    if (a < 0x80) out += String.fromCharCode(a);
    else if ((a & 0xe0) === 0xc0) out += String.fromCharCode(((a & 0x1f) << 6) | (buf[i++] & 0x3f));
    else out += String.fromCharCode(((a & 0x0f) << 12) | ((buf[i++] & 0x3f) << 6) | (buf[i++] & 0x3f));
  }
  return out;
}

function encodeMUtf8(s: string): Buffer {
  const bytes: number[] = [];
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 1 && c < 0x80) bytes.push(c);
    else if (c < 0x800) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    else bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
  }
  return Buffer.from(bytes);
}

class Reader {
  constructor(private b: Buffer, public p = 0) {}
  u8() { return this.b.readUInt8(this.p++); }
  i8() { return this.b.readInt8(this.p++); }
  i16() { const v = this.b.readInt16BE(this.p); this.p += 2; return v; }
  u16() { const v = this.b.readUInt16BE(this.p); this.p += 2; return v; }
  i32() { const v = this.b.readInt32BE(this.p); this.p += 4; return v; }
  i64() { const v = this.b.readBigInt64BE(this.p); this.p += 8; return v; }
  f32() { const v = this.b.readFloatBE(this.p); this.p += 4; return v; }
  f64() { const v = this.b.readDoubleBE(this.p); this.p += 8; return v; }
  str() { const n = this.u16(); const s = decodeMUtf8(this.b.subarray(this.p, this.p + n)); this.p += n; return s; }
  bytes(n: number) { const s = Buffer.from(this.b.subarray(this.p, this.p + n)); this.p += n; return s; }

  payload(t: number): Tag {
    switch (t) {
      case 1: return { t, v: this.i8() };
      case 2: return { t, v: this.i16() };
      case 3: return { t, v: this.i32() };
      case 4: return { t, v: this.i64() };
      case 5: return { t, v: this.f32() };
      case 6: return { t, v: this.f64() };
      case 7: return { t, v: this.bytes(this.i32()) };
      case 8: return { t, v: this.str() };
      case 9: {
        const item = this.u8();
        const n = this.i32();
        const v: Tag[] = [];
        for (let i = 0; i < n; i++) v.push(this.payload(item));
        return { t, item, v };
      }
      case 10: {
        const v = new Map<string, Tag>();
        for (;;) {
          const ct = this.u8();
          if (ct === 0) break;
          const name = this.str();
          v.set(name, this.payload(ct));
        }
        return { t, v };
      }
      case 11: { const n = this.i32(); const v = new Int32Array(n); for (let i = 0; i < n; i++) v[i] = this.i32(); return { t, v }; }
      case 12: { const n = this.i32(); const v = new BigInt64Array(n); for (let i = 0; i < n; i++) v[i] = this.i64(); return { t, v }; }
      default: throw new Error(`unknown NBT tag ${t}`);
    }
  }
}

function writePayload(tag: Tag, out: Buffer[]) {
  const num = (size: number, fn: (b: Buffer) => void) => { const b = Buffer.alloc(size); fn(b); out.push(b); };
  const str = (s: string) => { const e = encodeMUtf8(s); num(2, (b) => b.writeUInt16BE(e.length)); out.push(e); };
  switch (tag.t) {
    case 1: return num(1, (b) => b.writeInt8(tag.v));
    case 2: return num(2, (b) => b.writeInt16BE(tag.v));
    case 3: return num(4, (b) => b.writeInt32BE(tag.v));
    case 4: return num(8, (b) => b.writeBigInt64BE(tag.v));
    case 5: return num(4, (b) => b.writeFloatBE(tag.v));
    case 6: return num(8, (b) => b.writeDoubleBE(tag.v));
    case 7: num(4, (b) => b.writeInt32BE(tag.v.length)); out.push(tag.v); return;
    case 8: return str(tag.v);
    case 9:
      num(1, (b) => b.writeUInt8(tag.v.length ? tag.item : 0));
      num(4, (b) => b.writeInt32BE(tag.v.length));
      for (const item of tag.v) writePayload(item, out);
      return;
    case 10:
      for (const [name, child] of tag.v) {
        num(1, (b) => b.writeUInt8(child.t));
        str(name);
        writePayload(child, out);
      }
      num(1, (b) => b.writeUInt8(0));
      return;
    case 11: num(4, (b) => b.writeInt32BE(tag.v.length)); for (const x of tag.v) num(4, (b) => b.writeInt32BE(x)); return;
    case 12: num(4, (b) => b.writeInt32BE(tag.v.length)); for (const x of tag.v) num(8, (b) => b.writeBigInt64BE(x)); return;
  }
}

export function readNbt(buf: Buffer): { name: string; root: Tag & { t: 10 } } {
  const r = new Reader(buf);
  if (r.u8() !== 10) throw new Error("servers.dat: not an NBT compound");
  const name = r.str();
  return { name, root: r.payload(10) as Tag & { t: 10 } };
}

export function writeNbt(name: string, root: Tag & { t: 10 }): Buffer {
  const out: Buffer[] = [Buffer.from([10])];
  const e = encodeMUtf8(name);
  const len = Buffer.alloc(2);
  len.writeUInt16BE(e.length);
  out.push(len, e);
  writePayload(root, out);
  return Buffer.concat(out);
}

// ── Список серверів ─────────────────────────────────────────────────────────

const STATE_FILE = ".vyrii-serverlist.json";
const norm = (ip: string) => ip.trim().toLowerCase().replace(/:25565$/, "");

/**
 * Додати (або оновити) наш сервер першим у списку серверів гри.
 * Запис, який лаунчер додав раніше (навіть зі старою адресою), замінюється, а не дублюється.
 */
export async function ensureServerListed(gameDir: string, name: string, address: string) {
  if (!address.trim()) return;
  const file = path.join(gameDir, "servers.dat");
  const stateFile = path.join(gameDir, STATE_FILE);

  let rootName = "";
  let root: Tag & { t: 10 } = { t: 10, v: new Map() };
  try {
    ({ name: rootName, root } = readNbt(await fsp.readFile(file)));
  } catch {
    /* файлу ще немає або він пошкоджений — створимо новий */
  }
  const prev = await fsp.readFile(stateFile, "utf8").then((s) => JSON.parse(s) as { ip?: string }, () => ({} as { ip?: string }));

  const listTag = root.v.get("servers");
  const servers: Tag[] = listTag?.t === 9 && listTag.item === 10 ? listTag.v : [];
  const ours = new Set([norm(address), ...(prev.ip ? [norm(prev.ip)] : [])]);
  const isOurs = (s: Tag) => {
    if (s.t !== 10) return false;
    const ip = s.v.get("ip");
    return ip?.t === 8 && ours.has(norm(ip.v));
  };

  // Зберігаємо іконку й налаштування з нашого старого запису, якщо він був
  const old = servers.find(isOurs) as (Tag & { t: 10 }) | undefined;
  const entry: Tag & { t: 10 } = { t: 10, v: new Map(old?.v ?? []) };
  entry.v.set("name", { t: 8, v: name });
  entry.v.set("ip", { t: 8, v: address.trim() });

  const first = servers[0];
  const unchanged =
    first?.t === 10 && isOurs(first) && servers.filter(isOurs).length === 1 &&
    (first.v.get("name") as { v?: string } | undefined)?.v === name &&
    (first.v.get("ip") as { v?: string } | undefined)?.v === address.trim();
  if (!unchanged) {
    const list: Tag & { t: 9 } = { t: 9, item: 10, v: [entry, ...servers.filter((s) => !isOurs(s))] };
    root.v.set("servers", list);
    await fsp.mkdir(gameDir, { recursive: true });
    await fsp.writeFile(`${file}.tmp`, writeNbt(rootName, root));
    await fsp.rename(`${file}.tmp`, file);
  }
  if (prev.ip !== address.trim()) await fsp.writeFile(stateFile, JSON.stringify({ ip: address.trim() }));
}
