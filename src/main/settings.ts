// Налаштування гравця. Зберігаються у файлі settings.json (у службовій папці лаунчера).

import { app } from "electron";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type Language = "uk" | "en" | "be";
export type GpuPreference = "auto" | "high" | "low";

/** Налаштування окремого сервера */
export interface ServerSettings {
  /** Скільки оперативної пам'яті дати грі на цьому сервері (МБ). 0 = як рекомендує сервер */
  memoryMb: number;
}

export interface Settings {
  /** Налаштування кожного сервера окремо (ключ — id сервера) */
  servers: Record<string, ServerSettings>;
  /** Розмір вікна гри. null = стандартний розмір Minecraft */
  window: { width: number; height: number } | null;
  /** Запускати гру на весь екран */
  fullscreen: boolean;
  /** Яку відеокарту використовувати */
  gpu: GpuPreference;
  /** Папка з файлами гри. "" = стандартна (%APPDATA%\.vyrii) */
  gameDir: string;
  /** Мова лаунчера */
  language: Language;
}

const DEFAULTS: Settings = {
  servers: {}, window: null, fullscreen: false, gpu: "auto", gameDir: "", language: "uk",
};

const file = () => path.join(app.getPath("userData"), "settings.json");

/** Загальна пам'ять комп'ютера в МБ — щоб не дати грі більше, ніж є */
export const totalMemoryMb = () => Math.floor(os.totalmem() / 1024 / 1024);

let cache: Settings | null = null;

/** Привести значення до допустимих (захист від зламаного файлу чи дивних даних з інтерфейсу) */
function sanitize(raw: Partial<Settings>): Settings {
  const s = { ...DEFAULTS, ...raw };
  const clampMem = (v: unknown) => Math.max(0, Math.min(Math.round(Number(v) || 0), totalMemoryMb() - 1024));
  const servers: Settings["servers"] = {};
  if (s.servers && typeof s.servers === "object") {
    for (const [id, v] of Object.entries(s.servers)) {
      if (/^[A-Za-z0-9_-]{1,64}$/.test(id) && v && typeof v === "object") servers[id] = { memoryMb: clampMem(v.memoryMb) };
    }
  }
  let window: Settings["window"] = null;
  if (s.window && typeof s.window === "object") {
    const width = Math.round(Number(s.window.width));
    const height = Math.round(Number(s.window.height));
    if (width >= 640 && width <= 7680 && height >= 360 && height <= 4320) window = { width, height };
  }
  return {
    servers,
    window,
    fullscreen: s.fullscreen === true,
    gpu: (["auto", "high", "low"] as const).includes(s.gpu) ? s.gpu : "auto",
    gameDir: typeof s.gameDir === "string" && path.isAbsolute(s.gameDir) ? s.gameDir : "",
    language: (["uk", "en", "be"] as const).includes(s.language) ? s.language : "uk",
  };
}

export function getSettings(): Settings {
  if (!cache) {
    try {
      cache = sanitize(JSON.parse(fs.readFileSync(file(), "utf8")));
    } catch {
      cache = { ...DEFAULTS };
    }
  }
  return cache;
}

export function setSettings(patch: Partial<Settings>): Settings {
  cache = sanitize({ ...getSettings(), ...patch });
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(file(), JSON.stringify(cache, null, 2));
  return cache;
}

/** Налаштування конкретного сервера (зі значеннями за замовчуванням) */
export function getServerSettings(id: string): ServerSettings {
  return getSettings().servers[id] ?? { memoryMb: 0 };
}

export function setServerSettings(id: string, patch: Partial<ServerSettings>): ServerSettings {
  const servers = { ...getSettings().servers, [id]: { ...getServerSettings(id), ...patch } };
  setSettings({ servers });
  return getServerSettings(id);
}
