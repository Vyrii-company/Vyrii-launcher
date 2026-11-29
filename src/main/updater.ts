// Автооновлення лаунчера.
//
// При кожному запуску лаунчер питає https://vyrii.net/updates/latest.yml, чи є новіша версія.
// Якщо є — показує плашку «Йде оновлення…», завантажує інсталятор, сам закривається,
// тихо встановлює нову версію і відкривається знову. Гравцю нічого натискати не треба.
//
// Працює лише у встановленому лаунчері (Vyrii.exe), а не під час розробки (npm start).
//
// Захист від підробки: перед встановленням лаунчер звіряє цифровий підпис (latest.sig) з відкритим
// ключем, вшитим у лаунчер (update-key.ts). Підпис ставить лише tools/publish-launcher.mjs секретним
// ключем, який є тільки в адміністратора. Немає правильного підпису — оновлення не встановлюється.

import { app, BrowserWindow } from "electron";
import { autoUpdater, type UpdateDownloadedEvent } from "electron-updater";
import { createHash, verify } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { BACKEND_URL } from "./config";
import { UPDATE_PUBLIC_KEY } from "./update-key";

export type UpdateState =
  | { state: "idle" }
  | { state: "downloading"; version: string; percent: number }
  | { state: "ready"; version: string }
  | { state: "verifying"; version: string }
  | { state: "rejected"; version: string }
  | { state: "error" };

let status: UpdateState = { state: "idle" };
let notify: (s: UpdateState) => void = () => {};

/** Чи йде зараз оновлення (тоді грати не можна) */
export const isUpdating = () => ["downloading", "verifying", "ready"].includes(status.state);
export const updateStatus = () => status;

function set(s: UpdateState) {
  status = s;
  notify(s);
}

let started = false;

/** Журнал оновлень: %APPDATA%\vyrii-launcher\updater.log — щоб було видно, що пішло не так */
function log(level: string, ...args: unknown[]) {
  const line = `${new Date().toISOString()} [${level}] ${args.map((a) => (a instanceof Error ? a.stack ?? a.message : String(a))).join(" ")}\n`;
  try {
    fs.appendFileSync(path.join(app.getPath("userData"), "updater.log"), line);
  } catch {
    /* не вдалося записати журнал — не страшно */
  }
}

/** Перевірити й, якщо треба, встановити оновлення. onChange — щоб показувати стан в інтерфейсі. */
/**
 * onChange — показати стан в інтерфейсі; gameRunning — чи зараз запущена гра
 * (тоді встановлення чекає, поки гравець вийде з гри).
 */
export function checkForUpdates(onChange: (s: UpdateState) => void, gameRunning: () => boolean = () => false) {
  notify = onChange;
  notify(status); // показати поточний стан (напр. після перезавантаження інтерфейсу)
  if (!app.isPackaged || started) return; // під час розробки оновлень немає; перевіряємо лише раз за запуск
  started = true;

  autoUpdater.logger = {
    info: (...a: unknown[]) => log("info", ...a),
    warn: (...a: unknown[]) => log("warn", ...a),
    error: (...a: unknown[]) => log("error", ...a),
    debug: () => {},
  };
  log("info", `Лаунчер ${app.getVersion()}: перевіряю оновлення`);

  autoUpdater.autoDownload = true;
  // Встановлюємо лише після перевірки підпису — не «саме собою» при закритті лаунчера
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.disableDifferentialDownload = true; // завжди повний інсталятор — надійніше

  let version = "";
  autoUpdater.on("update-available", (info: { version: string }) => {
    version = info.version;
    set({ state: "downloading", version, percent: 0 });
  });
  autoUpdater.on("download-progress", (p: { percent: number }) => {
    set({ state: "downloading", version, percent: Math.round(p.percent) });
  });
  autoUpdater.on("update-downloaded", async (info: UpdateDownloadedEvent) => {
    set({ state: "verifying", version });
    const problem = await checkSignature(info.version, info.downloadedFile).catch((err: Error) => err.message);
    if (problem) {
      log("error", `Оновлення ${info.version} НЕ встановлено: ${problem}`);
      await fsp.rm(info.downloadedFile, { force: true }).catch(() => {});
      set({ state: "rejected", version });
      return;
    }
    set({ state: "ready", version });
    log("info", `Оновлення ${version} завантажено, підпис правильний — встановлюю`);
    // Поки йде гра — не чіпаємо лаунчер (він у фоні стежить за грою); встановимо після виходу з гри
    while (gameRunning()) await new Promise((r) => setTimeout(r, 5000));
    // Даємо гравцю 2 секунди побачити «Оновлення готове», потім:
    setTimeout(() => {
      // 1) повністю закриваємо лаунчер, щоб інсталятор не наткнувся на зайняті файли
      app.removeAllListeners("window-all-closed");
      for (const w of BrowserWindow.getAllWindows()) w.destroy();
      // 2) запускаємо інсталятор НЕ в тихому режимі (маленьке вікно прогресу — і видно помилку, якщо щось не так),
      //    після встановлення лаунчер відкриється сам
      autoUpdater.quitAndInstall(false, true);
    }, 2000);
  });
  autoUpdater.on("error", (err: Error) => {
    log("error", "Помилка оновлення:", err);
    // Не вдалося — не страшно: лаунчер працює далі, спробуємо наступного разу
    set({ state: "error" });
  });

  autoUpdater.checkForUpdates().catch(() => set({ state: "error" }));
}

/** SHA-512 файлу (base64), як у latest.yml */
async function sha512(file: string): Promise<string> {
  const h = createHash("sha512");
  for await (const chunk of fs.createReadStream(file)) h.update(chunk as Buffer);
  return h.digest("base64");
}

/** Перевірити підпис завантаженого інсталятора. null — усе гаразд, інакше — що не так. */
export async function checkSignature(version: string, file: string): Promise<string | null> {
  if (!UPDATE_PUBLIC_KEY) return "у лаунчер не вшито ключ перевірки (збери його через npm run dist)";
  const res = await fetch(`${BACKEND_URL}/updates/latest.sig`, { cache: "no-store" });
  if (!res.ok) return `немає файлу підпису (HTTP ${res.status})`;
  const sig = (await res.json()) as { version?: string; sha512?: string; signature?: string };
  if (sig.version !== version) return `підпис для іншої версії (${sig.version} замість ${version})`;
  const hash = await sha512(file);
  if (sig.sha512 !== hash) return "контрольна сума інсталятора не збігається з підписаною";
  const message = Buffer.from(`vyrii-launcher-update\n${version}\n${hash}`);
  const ok = verify(null, message, UPDATE_PUBLIC_KEY, Buffer.from(String(sig.signature ?? ""), "base64"));
  return ok ? null : "підпис неправильний — можливо, файл підмінено";
}
