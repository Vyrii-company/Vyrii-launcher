// Зрозумілі повідомлення про помилки.
// Будь-яку помилку зводимо до одного з кодів і показуємо гравцю простий текст
// (а технічні подробиці — у журналі лаунчера).

import { t } from "./i18n";

export type ErrorCode =
  | "offline" // немає інтернету або сервер не відповідає
  | "unavailable" // сервер відповів помилкою (напр. 500, 404)
  | "auth" // вхід застарів
  | "maintenance" // технічні роботи
  | "disk" // закінчилося місце
  | "locked" // файл зайнятий / немає доступу
  | "corrupt" // пошкоджений файл
  | "java" // не запустилася Java
  | "busy" // лаунчер зайнятий іншою справою
  | "unknown";

export class LauncherError extends Error {
  constructor(
    public code: ErrorCode,
    message: string,
    options?: { cause?: unknown }
  ) {
    super(message, options);
    this.name = "LauncherError";
  }
}

const OFFLINE = new Set([
  "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENETUNREACH", "EHOSTUNREACH",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "ECONNABORTED",
]);

/** Визначити, що за помилка (дивимося на саму помилку і її причини) */
export function classify(err: unknown): ErrorCode {
  let e: unknown = err;
  for (let depth = 0; e && depth < 6; depth++) {
    if (e instanceof LauncherError && e.code !== "unknown") return e.code;
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string") {
      if (OFFLINE.has(code)) return "offline";
      if (code === "ENOSPC") return "disk";
      if (code === "EBUSY" || code === "EPERM" || code === "EACCES") return "locked";
    }
    const msg = e instanceof Error ? e.message : String(e);
    if (/fetch failed|network|socket hang up/i.test(msg)) return "offline";
    e = (e as { cause?: unknown }).cause;
  }
  return "unknown";
}

/** Помилка для інтерфейсу: простий текст, код і технічні подробиці */
export function describe(err: unknown) {
  const code = classify(err);
  const raw = err instanceof Error ? err.message : String(err);
  // Для технічних робіт показуємо текст адміністрації, якщо він є
  const message = code === "maintenance" && raw && raw !== "maintenance" ? raw : t(`fe.${code}`);
  return { code, message, detail: raw === message ? "" : raw };
}
