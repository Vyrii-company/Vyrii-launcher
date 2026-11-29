// Журнал лаунчера: %APPDATA%\vyrii-launcher\launcher.log
// Сюди пишуться помилки з подробицями — щоб гравець міг надіслати файл адміністрації.

import { app } from "electron";
import fs from "node:fs";
import path from "node:path";

const MAX_BYTES = 2 * 1024 * 1024;

export const launcherLogPath = () => path.join(app.getPath("userData"), "launcher.log");

function text(a: unknown): string {
  if (a instanceof Error) {
    let s = a.stack ?? `${a.name}: ${a.message}`;
    let cause = (a as { cause?: unknown }).cause;
    for (let i = 0; cause && i < 4; i++) {
      s += `\n  причина: ${cause instanceof Error ? cause.stack ?? cause.message : String(cause)}`;
      cause = (cause as { cause?: unknown }).cause;
    }
    return s;
  }
  return typeof a === "string" ? a : JSON.stringify(a);
}

export function log(level: "info" | "warn" | "error", ...args: unknown[]) {
  const file = launcherLogPath();
  try {
    // Не даємо журналу розростися: старий переносимо в launcher.old.log
    if (fs.existsSync(file) && fs.statSync(file).size > MAX_BYTES) {
      fs.renameSync(file, path.join(path.dirname(file), "launcher.old.log"));
    }
    fs.appendFileSync(file, `${new Date().toISOString()} [${level}] ${args.map(text).join(" ")}\n`);
  } catch {
    /* не вдалося записати журнал — не страшно */
  }
}
