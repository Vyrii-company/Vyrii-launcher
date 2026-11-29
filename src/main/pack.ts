// Перевірка й синхронізація збірки сервера перед кожним запуском гри.
//
// 1. Беремо з бекенду список файлів збірки (шлях, контрольна сума SHA-1, розмір, звідки качати).
// 2. Звіряємо кожен файл у папці гри: немає або не збігається сума → завантажуємо заново.
//    Щоб не перераховувати суми щоразу, пам'ятаємо їх (за розміром і часом зміни файлу).
// 3. У «строгих» папках (за замовчуванням mods) видаляємо все, чого немає в збірці:
//    старі версії модів і моди, підкинуті вручну. В інших папках прибираємо лише файли,
//    які колись поставила збірка, але їх у ній більше немає (напр. старий ресурспак).
// 4. Файли з позначкою once (напр. options.txt) кладемо лише якщо їх ще немає — налаштування гравця не чіпаємо.

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { BACKEND_URL, paths } from "./config";
import { downloadAll, hashFile, type DlTask, type ProgressInfo } from "./net";
import { LauncherError } from "./errors";
import { t } from "./i18n";
import type { Session } from "./auth";

interface PackFile {
  path: string;
  sha1: string;
  size: number;
  url: string;
  once?: boolean;
}
interface Manifest {
  serverId: string;
  version: string;
  strict: string[];
  files: PackFile[];
}

type Report = (stage: string, p?: ProgressInfo) => void;
type HashCache = Record<string, { size: number; mtimeMs: number; sha1: string }>;
/** Що лаунчер пам'ятає про папку гри: суми файлів і які файли поставлено зі збірки */
interface PackState {
  hashes: HashCache;
  managed: string[];
}

const CACHE_FILE = ".vyrii-hashes.json";

/** Чи веде адреса на наш бекенд (тільки туди можна надсилати токен гравця) */
function sameOrigin(url: string): boolean {
  try {
    return new URL(url).origin === new URL(BACKEND_URL).origin;
  } catch {
    return false;
  }
}

/** Шлях із маніфесту безпечний: відносний, без ".." і без дивних символів */
function safeRel(rel: string): boolean {
  if (!rel || rel.startsWith("/") || rel.includes("\\") || /^[A-Za-z]:/.test(rel)) return false;
  return rel.split("/").every((p) => p && p !== "." && p !== "..");
}

async function fetchManifest(serverId: string, session: Session): Promise<Manifest> {
  let res: Response;
  try {
    res = await fetch(`${BACKEND_URL}/api/servers/${encodeURIComponent(serverId)}/manifest`, {
      headers: { Authorization: `Bearer ${session.accessToken}` },
    });
  } catch (err) {
    throw new LauncherError("offline", t("err.packUnavailable", { status: "—" }), { cause: err });
  }
  if (res.status === 423) throw new LauncherError("maintenance", "maintenance");
  if (res.status === 401) throw new LauncherError("auth", t("session.expired"));
  if (!res.ok) throw new LauncherError("unavailable", t("err.packUnavailable", { status: res.status }));
  const m = (await res.json()) as Manifest;
  if (!Array.isArray(m.files) || !Array.isArray(m.strict)) throw new Error(t("err.packUnavailable", { status: "?" }));
  return m;
}

/** Усі файли в папці (відносні шляхи через "/") */
async function listFiles(root: string, rel = ""): Promise<string[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(path.join(root, rel), { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const e of entries) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...(await listFiles(root, r)));
    else out.push(r);
  }
  return out;
}

export interface SyncResult {
  downloaded: number;
  removed: number;
  checked: number;
}

/**
 * Перевірити й синхронізувати збірку сервера. Викликається перед кожним запуском гри.
 * verify — не довіряти збереженим сумам, перерахувати кожен файл (кнопка «Перевірити файли»).
 */
export async function syncPack(serverId: string, session: Session, report: Report, verify = false): Promise<SyncResult> {
  report(t("stage.packCheck"));
  const manifest = await fetchManifest(serverId, session);
  const gameDir = paths().instance(serverId);
  await fsp.mkdir(gameDir, { recursive: true });

  const cachePath = path.join(gameDir, CACHE_FILE);
  let state: PackState = { hashes: {}, managed: [] };
  try {
    const raw = JSON.parse(await fsp.readFile(cachePath, "utf8"));
    state = raw && Array.isArray(raw.managed) ? raw : { hashes: raw ?? {}, managed: [] };
  } catch {
    /* кешу ще немає */
  }
  const cache = state.hashes;

  // 1. Перевірка кожного файлу
  const files = manifest.files.filter((f) => safeRel(f.path) && /^[a-f0-9]{40}$/.test(f.sha1));
  const tasks: DlTask[] = [];
  let checked = 0;
  for (const f of files) {
    const dest = path.join(gameDir, ...f.path.split("/"));
    let ok = false;
    try {
      const st = await fsp.stat(dest);
      if (f.once) {
        ok = true; // уже є — налаштування гравця не чіпаємо
      } else if (st.size === f.size) {
        const c = cache[f.path];
        const sha1 = !verify && c && c.size === st.size && c.mtimeMs === st.mtimeMs ? c.sha1 : await hashFile(dest, "sha1");
        cache[f.path] = { size: st.size, mtimeMs: st.mtimeMs, sha1 };
        ok = sha1 === f.sha1;
      }
    } catch {
      ok = false; // файлу немає
    }
    if (!ok) {
      tasks.push({
        url: f.url, dest, sha1: f.sha1, size: f.size, force: true,
        // Файли збірки — лише для своїх. Токен надсилаємо тільки на наш бекенд, нікуди більше.
        headers: sameOrigin(f.url) ? { Authorization: `Bearer ${session.accessToken}` } : undefined,
      });
    }
    report(t("stage.packCheck"), { done: ++checked, total: files.length, checking: true });
  }

  // 2. Завантаження відсутнього й зміненого
  if (tasks.length) {
    await downloadAll(tasks, (pr) => report(t("stage.packDownload"), pr), { concurrency: 8 });
    for (const task of tasks) {
      const st = await fsp.stat(task.dest);
      const rel = path.relative(gameDir, task.dest).split(path.sep).join("/");
      cache[rel] = { size: st.size, mtimeMs: st.mtimeMs, sha1: task.sha1! };
    }
  }

  // 3. Прибираємо файли збірки, яких у ній більше немає
  const wanted = new Set(files.map((f) => f.path.toLowerCase()));
  let removed = 0;
  for (const rel of state.managed) {
    if (!safeRel(rel) || wanted.has(rel.toLowerCase())) continue;
    const full = path.join(gameDir, ...rel.split("/"));
    if (fs.existsSync(full)) {
      await fsp.rm(full, { force: true });
      removed++;
    }
    delete cache[rel];
  }

  // 3½. «Строгі» папки (за замовчуванням mods) — видаляємо все, чого немає в збірці
  for (const dir of manifest.strict.filter((d) => safeRel(d))) {
    for (const rel of await listFiles(path.join(gameDir, ...dir.split("/")))) {
      const full = `${dir}/${rel}`;
      if (!wanted.has(full.toLowerCase())) {
        await fsp.rm(path.join(gameDir, ...full.split("/")), { force: true });
        delete cache[full];
        removed++;
      }
    }
  }

  // Запам'ятовуємо, що поставлено зі збірки (файли "once" після першого разу належать гравцю)
  state.managed = files.filter((f) => !f.once).map((f) => f.path);
  await fsp.writeFile(cachePath, JSON.stringify(state)).catch(() => {});
  return { downloaded: tasks.length, removed, checked };
}
