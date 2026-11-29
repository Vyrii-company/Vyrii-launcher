// Завантаження файлів з перевіркою контрольних сум і показом прогресу (МБ і швидкість).

import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { t } from "./i18n";
import { LauncherError, classify } from "./errors";

export async function getJson<T>(url: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch (err) {
    throw new LauncherError("offline", t("err.http", { status: "—", url }), { cause: err });
  }
  if (!res.ok) throw new LauncherError("unavailable", t("err.http", { status: res.status, url }));
  return (await res.json()) as T;
}

export interface DlTask {
  url: string;
  dest: string;
  sha1?: string;
  size?: number;
  /** Завантажити, навіть якщо файл уже є (перевірку зроблено заздалегідь) */
  force?: boolean;
  /** Додаткові заголовки запиту (напр. токен для файлів збірки) */
  headers?: Record<string, string>;
}

/** Хід роботи: спершу перевірка файлів (checking), потім завантаження (bytes/totalBytes/speed) */
export interface ProgressInfo {
  done: number;
  total: number;
  checking?: boolean;
  bytes?: number;
  totalBytes?: number;
  /** Швидкість, байт за секунду */
  speed?: number;
}
export type Progress = (p: ProgressInfo) => void;

export interface DlOptions {
  concurrency?: number;
  /** Повна перевірка: рахувати контрольну суму кожного файлу, навіть якщо розмір збігається */
  verify?: boolean;
  /** Сюди додається кількість реально завантажених файлів */
  stats?: { downloaded: number };
}

async function hashFile(file: string, algo: "sha1" | "sha256"): Promise<string> {
  const h = createHash(algo);
  for await (const chunk of fs.createReadStream(file)) h.update(chunk as Buffer);
  return h.digest("hex");
}

/** Чи треба (пере)завантажити файл. Звичайно — за розміром (швидко), при повній перевірці — за сумою. */
async function needsDownload(task: DlTask, verify: boolean): Promise<boolean> {
  try {
    const st = await fsp.stat(task.dest);
    if (task.size !== undefined && st.size !== task.size) return true;
    if (task.sha1 && (verify || task.size === undefined)) return (await hashFile(task.dest, "sha1")) !== task.sha1;
    return false;
  } catch {
    return true;
  }
}

/** Завантажити один файл. onBytes — скільки байтів щойно прийшло (від'ємне — відкат невдалої спроби). */
async function downloadOne(task: DlTask, onBytes: (n: number) => void): Promise<void> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    let received = 0;
    try {
      const res = await fetch(task.url, { headers: task.headers });
      if (!res.ok) {
        throw new LauncherError(res.status === 401 || res.status === 403 ? "auth" : "unavailable", `HTTP ${res.status}`);
      }
      const hash = createHash("sha1");
      const chunks: Buffer[] = [];
      if (res.body) {
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const buf = Buffer.from(value);
          chunks.push(buf);
          hash.update(buf);
          received += buf.length;
          onBytes(buf.length);
        }
      }
      if (task.sha1 && hash.digest("hex") !== task.sha1) throw new LauncherError("corrupt", t("err.corrupt"));
      await fsp.mkdir(path.dirname(task.dest), { recursive: true });
      const tmp = `${task.dest}.part`;
      await fsp.writeFile(tmp, Buffer.concat(chunks));
      await fsp.rename(tmp, task.dest);
      return;
    } catch (err) {
      onBytes(-received);
      lastErr = err;
      // Немає місця чи доступу до файлу — повтор не допоможе
      const code = classify(err);
      if (code === "disk" || code === "locked" || code === "auth") break;
      await new Promise((r) => setTimeout(r, 700 * attempt));
    }
  }
  const message = String((lastErr as Error)?.message ?? lastErr);
  throw new LauncherError(classify(lastErr), t("err.download", { url: task.url, error: message }), { cause: lastErr });
}

/** Лічильник швидкості: середня за останні 3 секунди */
function speedMeter() {
  const samples: { at: number; bytes: number }[] = [];
  return (bytes: number) => {
    const now = Date.now();
    samples.push({ at: now, bytes });
    while (samples.length > 2 && now - samples[0].at > 3000) samples.shift();
    const first = samples[0];
    const dt = (now - first.at) / 1000;
    return dt > 0.3 ? Math.max(0, (bytes - first.bytes) / dt) : 0;
  };
}

/** Паралельно виконати fn для кожного елемента (не більше limit одночасно) */
async function pool<T>(items: T[], limit: number, fn: (item: T) => Promise<void>) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length || 1) }, worker));
}

/**
 * Завантажити багато файлів. Спершу перевіряємо, яких бракує, потім качаємо лише їх.
 * Повертає кількість завантажених файлів.
 */
export async function downloadAll(tasks: DlTask[], onProgress?: Progress, opts: DlOptions = {}): Promise<number> {
  const unique = [...new Map(tasks.map((task) => [task.dest, task])).values()];
  const verify = !!opts.verify;

  let lastReport = 0;
  const report = (p: ProgressInfo, force = false) => {
    const now = Date.now();
    if (!force && now - lastReport < 150) return;
    lastReport = now;
    onProgress?.(p);
  };

  // 1. Перевірка: яких файлів бракує або вони пошкоджені
  const todo: DlTask[] = [];
  let checked = 0;
  report({ done: 0, total: unique.length, checking: true }, true);
  await pool(unique, verify ? 4 : 32, async (task) => {
    if (task.force || (await needsDownload(task, verify))) todo.push(task);
    report({ done: ++checked, total: unique.length, checking: true });
  });

  // 2. Завантаження лише потрібного
  if (todo.length) {
    const totalBytes = todo.reduce((sum, task) => sum + (task.size ?? 0), 0);
    let bytes = 0;
    let done = 0;
    const speed = speedMeter();
    const snapshot = (force = false) =>
      report({ done, total: todo.length, bytes, totalBytes: Math.max(totalBytes, bytes), speed: speed(bytes) }, force);
    snapshot(true);
    await pool(todo, opts.concurrency ?? 16, async (task) => {
      await downloadOne(task, (n) => {
        bytes += n;
        snapshot();
      });
      done++;
      snapshot();
    });
    snapshot(true);
  }
  if (opts.stats) opts.stats.downloaded += todo.length;
  return todo.length;
}

export { hashFile };

/** "group:artifact:version[:classifier][@ext]" → шлях у maven-репозиторії */
export function mavenPath(name: string): string {
  const [coords, ext = "jar"] = name.split("@");
  const [group, artifact, version, classifier] = coords.split(":");
  const file = `${artifact}-${version}${classifier ? `-${classifier}` : ""}.${ext}`;
  return `${group.replace(/\./g, "/")}/${artifact}/${version}/${file}`;
}
