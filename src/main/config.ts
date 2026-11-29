// Налаштування лаунчера.

import { app } from "electron";
import path from "node:path";
import { getSettings } from "./settings";

/**
 * Адреса бекенду (сайт, вхід, профілі).
 * Для тестів на своєму ПК без тунелю можна тимчасово запустити лаунчер з іншою адресою:
 *   у PowerShell:  $env:MC_BACKEND_URL="http://localhost:3000"; npm start
 */
export const BACKEND_URL = (process.env.MC_BACKEND_URL ?? "https://vyrii.net").replace(/\/$/, "");

/** Назва папки з файлами гри (у %APPDATA% на Windows). */
const GAME_FOLDER = ".vyrii";

/** Назва підпапки, яку лаунчер створює, коли гравець вибирає свою папку для гри */
export const GAME_FOLDER_NAME = "vyrii";

/** Стандартна папка гри */
export const defaultGameDir = () => path.join(app.getPath("appData"), GAME_FOLDER);

export const LAUNCHER_NAME = "vyrii";
/** Версія лаунчера — береться з package.json ("version") */
export const LAUNCHER_VERSION = app.getVersion();

/** Усі папки, де лаунчер зберігає файли. Спільні для всіх серверів, крім instances. */
export function paths() {
  const root = getSettings().gameDir || defaultGameDir();
  return {
    root,
    versions: path.join(root, "versions"),
    libraries: path.join(root, "libraries"),
    assets: path.join(root, "assets"),
    runtime: path.join(root, "runtime"),
    /** Окрема папка гри для кожного сервера: свої моди, налаштування, скріншоти */
    instance: (serverId: string) => path.join(root, "instances", serverId),
    authlib: path.join(root, "authlib-injector.jar"),
  };
}
