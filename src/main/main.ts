// Головний процес лаунчера: вікно та команди, які викликає інтерфейс.

import { app, BrowserWindow, dialog, ipcMain, shell } from "electron";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { BACKEND_URL, defaultGameDir, GAME_FOLDER_NAME, paths } from "./config";
import { getSession, login, logout } from "./auth";
import { install, launch, type GameServer } from "./minecraft";
import { getServerSettings, getSettings, setServerSettings, setSettings, totalMemoryMb, type Settings } from "./settings";
import { applyGpuPreference } from "./gpu";
import { syncPack } from "./pack";
import { checkForUpdates, isUpdating, updateStatus } from "./updater";
import { getDefaultSkins } from "./defaultskins";
import { dictionary, LANGUAGE_NAMES, MINECRAFT_LANG, t } from "./i18n";
import { describe, LauncherError } from "./errors";
import { launcherLogPath, log } from "./log";
import { discordPresence } from "./discord";
import type { ProgressInfo } from "./net";
import { ensureServerListed } from "./serverlist";

// Службова папка лаунчера (вхід, налаштування) — завжди %APPDATA%\vyrii-launcher,
// і під час розробки (npm start), і в зібраному .exe, щоб вони не «губилися» між версіями.
{
  const appData = app.getPath("appData");
  const userData = path.join(appData, "vyrii-launcher");
  // Переносимо вхід і налаштування зі старої папки (коли лаунчер ще називався mc-project)
  const old = path.join(appData, "mc-project-launcher");
  if (!fs.existsSync(userData) && fs.existsSync(old)) {
    fs.mkdirSync(userData, { recursive: true });
    for (const f of ["session.bin", "settings.json", "updater.log"]) {
      try {
        fs.copyFileSync(path.join(old, f), path.join(userData, f));
      } catch {
        /* файлу немає — пропускаємо */
      }
    }
  }
  app.setPath("userData", userData);
}

interface PlayerCard {
  name: string;
  skin: { url: string; slim: boolean; dataUrl?: string } | null;
}

interface ServerInfo extends GameServer {
  description: string;
  memoryMb: number;
  maintenance: { message: string; canJoin: boolean } | null;
  status: { up: boolean; online: number; max: number | null; players: PlayerCard[] } | null;
}

let win: BrowserWindow | null = null;
/** Лаунчер зайнятий: встановлення, перевірка файлів або гра запущена */
let playing = false;

function createWindow() {
  win = new BrowserWindow({
    width: 1000,
    height: 640,
    minWidth: 820,
    minHeight: 520,
    backgroundColor: "#12141a",
    title: t("brand"),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "../../preload/preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadFile(path.join(__dirname, "../../renderer/index.html"));

  // Після завантаження інтерфейсу — перевіряємо оновлення лаунчера
  win.webContents.once("did-finish-load", () => {
    checkForUpdates((s) => send("update:status", s), () => playing);
    refreshPresence();
  });

  // Вікно лаунчера ніколи не переходить на інші сторінки (щоб чужий сайт не отримав доступу до лаунчера)
  win.webContents.on("will-navigate", (e, url) => {
    if (url === win?.webContents.getURL()) return; // перезавантаження інтерфейсу (зміна мови) — можна
    e.preventDefault();
    if (url.startsWith("https://")) shell.openExternal(url);
  });

  // Посилання з інтерфейсу відкриваємо у звичайному браузері, а не в лаунчері
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://")) shell.openExternal(url);
    return { action: "deny" };
  });
}

/** Вікно лаунчера, якщо воно ще існує (його могли закрити, напр. перед встановленням оновлення) */
const ui = () => (win && !win.isDestroyed() ? win : null);
const send = (channel: string, data: unknown) => ui()?.webContents.send(channel, data);

/** Список серверів (бекенд віддає його лише гравцям, які увійшли) */
async function fetchServers(): Promise<ServerInfo[]> {
  return authedFetch<ServerInfo[]>("/api/servers");
}

/** Запит до бекенду від імені гравця (з токеном гри) */
async function authedFetch<T>(pathname: string, init: RequestInit = {}): Promise<T> {
  const session = await getSession();
  if (!session) throw new LauncherError("auth", t("session.expired"));
  let res: Response;
  try {
    res = await fetch(`${BACKEND_URL}${pathname}`, {
      ...init,
      headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${session.accessToken}` },
    });
  } catch (err) {
    throw new LauncherError("offline", t("fe.offline"), { cause: err });
  }
  const data = (await res.json().catch(() => ({}))) as T & { error?: string; message?: string };
  if (res.status === 401) throw new LauncherError("auth", t("session.expired"));
  if (!res.ok) {
    throw new LauncherError(res.status >= 500 ? "unavailable" : "unknown", data.error ?? data.message ?? t("err.status", { status: res.status }));
  }
  return data;
}

/** Налаштування з бекенду: ID Discord-застосунку для статусу в Discord і адреса сайту */
let launcherConfig: { discordClientId: string; site: string; brand: string } | null = null;
async function getLauncherConfig() {
  launcherConfig ??= await authedFetch<{ discordClientId: string; site: string; brand: string }>("/api/launcher/config");
  return launcherConfig;
}

interface Profile {
  skin: { url: string; model: string; dataUrl?: string } | null;
  [key: string]: unknown;
}

/** Файл скіна як data:URL (інтерфейс не ходить в інтернет сам). Кешуємо — скіни за адресою не змінюються. */
const skinCache = new Map<string, string>();
async function skinData(url: string): Promise<string | undefined> {
  let data = skinCache.get(url);
  if (!data) {
    try {
      const r = await fetch(url);
      if (r.ok) {
        data = `data:image/png;base64,${Buffer.from(await r.arrayBuffer()).toString("base64")}`;
        skinCache.set(url, data);
      }
    } catch {
      /* без обличчя — не страшно */
    }
  }
  return data;
}

/** Додати до профілю сам файл скіна (data:URL), щоб інтерфейс міг його намалювати */
async function withSkin(p: Profile): Promise<Profile> {
  if (p.skin?.url) p.skin.dataUrl = await skinData(p.skin.url);
  return p;
}

/** Сервери для інтерфейсу: з обличчями гравців онлайн */
async function serversForUi(): Promise<ServerInfo[]> {
  const list = await fetchServers();
  const jobs: Promise<void>[] = [];
  for (const s of list) {
    for (const p of s.status?.players ?? []) {
      const skin = p.skin;
      if (skin?.url?.startsWith(BACKEND_URL + "/")) jobs.push(skinData(skin.url).then((d) => void (skin.dataUrl = d)));
    }
  }
  await Promise.all(jobs);
  return list;
}

// ── Команди для інтерфейсу ─────────────────────────────────────────────────

ipcMain.handle("profile:get", async () => withSkin(await authedFetch<Profile>("/api/profile")));

ipcMain.handle("profile:uploadSkin", async (_e, bytes: Uint8Array, model: string) => {
  if (!(bytes instanceof Uint8Array) || bytes.length > 64 * 1024) throw new Error(t("err.tooBig"));
  const m = model === "slim" ? "slim" : "classic";
  return withSkin(
    await authedFetch<Profile>(`/api/profile/skin?model=${m}`, {
      method: "POST",
      headers: { "Content-Type": "image/png" },
      body: Buffer.from(bytes),
    })
  );
});

ipcMain.handle("profile:resetSkin", async () =>
  withSkin(await authedFetch<Profile>("/api/profile/skin", { method: "DELETE" }))
);

ipcMain.handle("session:get", async () => {
  const s = await getSession();
  return s ? { profile: s.profile, user: s.user } : null;
});

ipcMain.handle("session:login", async () => {
  const s = await login();
  refreshPresence();
  ui()?.show();
  ui()?.focus();
  return { profile: s.profile, user: s.user };
});

ipcMain.handle("session:logout", async () => {
  await logout();
  launcherConfig = null;
  discordPresence.clear();
});

ipcMain.handle("servers:list", () => serversForUi());

/** Відкрити журнал: лаунчера, гри (останній запуск) або звіт про збій */
let lastCrashReport: string | null = null;
ipcMain.handle("logs:open", async (_e, kind: string, serverId?: string) => {
  if (kind === "launcher") {
    if (!fs.existsSync(launcherLogPath())) log("info", "Журнал створено");
    return shell.openPath(launcherLogPath());
  }
  if (kind === "crash" && lastCrashReport && fs.existsSync(lastCrashReport)) return shell.openPath(lastCrashReport);
  if (kind === "game" && validId(serverId)) {
    const file = path.join(paths().instance(serverId), "launcher-log.txt");
    if (fs.existsSync(file)) return shell.openPath(file);
  }
  return "";
});

// ── Переклади і налаштування ───────────────────────────────────────────────

ipcMain.handle("update:get", () => updateStatus());
ipcMain.handle("skin:defaults", () => getDefaultSkins());

ipcMain.handle("i18n:get", () => ({ lang: getSettings().language, dict: dictionary() }));

/** Налаштування разом з довідковими даними для інтерфейсу */
function settingsForUi() {
  return {
    ...getSettings(),
    totalMemoryMb: totalMemoryMb(),
    gameDirPath: paths().root,
    platform: process.platform,
    languages: LANGUAGE_NAMES,
    appVersion: app.getVersion(),
  };
}

ipcMain.handle("settings:get", () => settingsForUi());

ipcMain.handle("settings:set", (_e, patch: Partial<Settings>) => {
  // Папку гри змінюємо лише через settings:changeGameDir, а сервери — через server:setSettings
  const { gameDir: _dir, servers: _servers, ...rest } = patch ?? {};
  setSettings(rest);
  ui()?.setTitle(t("brand"));
  return settingsForUi();
});

ipcMain.handle("settings:openGameDir", async () => {
  await fsp.mkdir(paths().root, { recursive: true });
  shell.openPath(paths().root);
});

/** Чи є в папці хоч якісь файли */
const hasFiles = (dir: string) => {
  try {
    return fs.readdirSync(dir).length > 0;
  } catch {
    return false;
  }
};

/** Змінити папку гри: "choose" — вибрати нову, "default" — повернути стандартну */
ipcMain.handle("settings:changeGameDir", async (_e, mode: "choose" | "default") => {
  if (playing) throw new Error(t("dir.busy"));
  const oldRoot = paths().root;

  let newRoot: string;
  if (mode === "default") {
    newRoot = defaultGameDir();
  } else {
    const r = await dialog.showOpenDialog(win!, {
      title: t("dir.chooseTitle"),
      properties: ["openDirectory", "createDirectory"],
    });
    if (r.canceled || !r.filePaths[0]) return settingsForUi();
    const chosen = r.filePaths[0];
    // Створюємо свою підпапку, щоб не змішувати файли гри з чужими
    newRoot = path.basename(chosen) === GAME_FOLDER_NAME ? chosen : path.join(chosen, GAME_FOLDER_NAME);
  }
  if (path.resolve(newRoot) === path.resolve(oldRoot)) return settingsForUi();
  if (path.resolve(newRoot).startsWith(path.resolve(oldRoot) + path.sep)) throw new Error(t("dir.inside"));
  // Не можна класти гру в папку самого лаунчера — при оновленні лаунчера її буде стерто
  const appDir = path.dirname(app.getPath("exe"));
  if (app.isPackaged && (path.resolve(newRoot) + path.sep).startsWith(path.resolve(appDir) + path.sep)) {
    throw new Error(t("dir.insideApp"));
  }

  if (hasFiles(oldRoot)) {
    const { response } = await dialog.showMessageBox(win!, {
      type: "question",
      title: t("dir.moveTitle"),
      message: t("dir.moveMessage", { path: newRoot }),
      detail: t("dir.moveDetail"),
      buttons: [t("dir.move"), t("dir.fresh"), t("dir.cancel")],
      defaultId: 0,
      cancelId: 2,
    });
    if (response === 2) return settingsForUi();
    if (response === 0) {
      send("settings:moving", true);
      try {
        await fsp.mkdir(path.dirname(newRoot), { recursive: true });
        try {
          await fsp.rename(oldRoot, newRoot); // той самий диск — миттєво
        } catch {
          await fsp.cp(oldRoot, newRoot, { recursive: true, force: true }); // інший диск — копіюємо
          await fsp.rm(oldRoot, { recursive: true, force: true });
        }
      } catch (err) {
        throw new Error(t("dir.moveFailed", { error: (err as Error).message }));
      } finally {
        send("settings:moving", false);
      }
    }
  }
  setSettings({ gameDir: path.resolve(newRoot) === path.resolve(defaultGameDir()) ? "" : newRoot });
  return settingsForUi();
});

// ── Налаштування окремого сервера ──────────────────────────────────────────

const validId = (id: unknown): id is string => typeof id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(id);

/** Скільки місця займає папка (у байтах) */
async function folderSize(dir: string): Promise<number> {
  let total = 0;
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) total += await folderSize(full);
    else if (e.isFile()) total += (await fsp.stat(full).catch(() => ({ size: 0 }))).size;
  }
  return total;
}

async function serverSettingsForUi(id: string) {
  const server = (await fetchServers().catch(() => [] as ServerInfo[])).find((s) => s.id === id);
  const dir = paths().instance(id);
  return {
    ...getServerSettings(id),
    recommendedMb: server?.memoryMb ?? 4096,
    totalMemoryMb: totalMemoryMb(),
    instancePath: dir,
    exists: fs.existsSync(dir),
    sizeBytes: await folderSize(dir),
  };
}

ipcMain.handle("server:getSettings", (_e, id: string) => {
  if (!validId(id)) throw new Error(t("game.serverNotFound"));
  return serverSettingsForUi(id);
});

ipcMain.handle("server:setSettings", (_e, id: string, patch: { memoryMb?: number }) => {
  if (!validId(id)) throw new Error(t("game.serverNotFound"));
  setServerSettings(id, { memoryMb: Number(patch?.memoryMb) || 0 });
  return serverSettingsForUi(id);
});

ipcMain.handle("game:openFolder", async (_e, id: string) => {
  if (!validId(id)) return;
  const dir = paths().instance(id);
  await fsp.mkdir(dir, { recursive: true });
  shell.openPath(dir);
});

/** Видалити файли гри цього сервера — у кошик, щоб можна було відновити */
ipcMain.handle("server:deleteFiles", async (_e, id: string, serverName: string) => {
  if (!validId(id)) throw new Error(t("game.serverNotFound"));
  if (playing) throw new Error(t("srv.busy"));
  const dir = paths().instance(id);
  if (!fs.existsSync(dir)) return serverSettingsForUi(id);

  const { response } = await dialog.showMessageBox(win!, {
    type: "warning",
    title: t("srv.deleteTitle"),
    message: t("srv.deleteMessage", { name: String(serverName ?? id) }),
    detail: t("srv.deleteDetail"),
    buttons: [t("srv.deleteConfirm"), t("dir.cancel")],
    defaultId: 1,
    cancelId: 1,
  });
  if (response !== 0) return serverSettingsForUi(id);

  try {
    await shell.trashItem(dir);
  } catch (err) {
    throw new Error(t("srv.deleteFailed", { error: (err as Error).message }));
  }
  return serverSettingsForUi(id);
});

/** Підготувати гру: Minecraft, Java, збірка модів. verify — повна перевірка всіх файлів. */
async function prepare(serverId: string, verify: boolean) {
  const session = await getSession();
  if (!session) throw new LauncherError("auth", t("session.expired"));

  const server = (await fetchServers()).find((s) => s.id === serverId);
  if (!server) throw new LauncherError("unknown", t("game.serverNotFound"));
  if (server.maintenance && !server.maintenance.canJoin) {
    throw new LauncherError("maintenance", server.maintenance.message || "maintenance");
  }

  const report = (stage: string, p?: ProgressInfo) => send("game:progress", { stage, ...p });
  const stats = { downloaded: 0 };
  const inst = await install(server, report, { verify, stats, accessToken: session.accessToken });
  // Перевірка й синхронізація збірки модів сервера
  const pack = await syncPack(server.id, session, report, verify);
  return { session, server, inst, fixed: stats.downloaded + pack.downloaded + pack.removed };
}

/** Що пішло не так у грі: дивимося в кінець журналу гри */
async function crashHint(logFile: string): Promise<"oom" | "memTooMuch" | "mods" | "generic"> {
  let tail = "";
  try {
    const fh = await fsp.open(logFile, "r");
    const { size } = await fh.stat();
    const len = Math.min(size, 256 * 1024);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, size - len);
    await fh.close();
    tail = buf.toString("utf8");
  } catch {
    return "generic";
  }
  if (/Could not reserve enough space|Invalid maximum heap size|Initial heap size set to a larger value/i.test(tail)) return "memTooMuch";
  if (/OutOfMemoryError/i.test(tail)) return "oom";
  if (/Incompatible mods? found|Mod resolution failed|requires .{0,80} which is missing|MixinApplyError|Mixin apply.{0,40}failed|FormattedException|ModResolutionException/i.test(tail)) {
    return "mods";
  }
  return "generic";
}

/** Найновіший звіт про збій, створений після початку гри */
async function newestCrashReport(gameDir: string, since: number): Promise<string | null> {
  const dir = path.join(gameDir, "crash-reports");
  try {
    let best: { file: string; at: number } | null = null;
    for (const name of await fsp.readdir(dir)) {
      const file = path.join(dir, name);
      const at = (await fsp.stat(file)).mtimeMs;
      if (at >= since && (!best || at > best.at)) best = { file, at };
    }
    return best?.file ?? null;
  } catch {
    return null;
  }
}

// ── Статус у Discord ───────────────────────────────────────────────────────
// Поки лаунчер відкритий (і коли він у фоні під час гри) — у Discord видно «Грає в Vyrii».
// У лаунчері: «У лаунчері», у грі: назва сервера й версія. Discord запустили пізніше — підхопимо.

const launcherStartedAt = Date.now();
let playingOn: { server: ServerInfo; startedAt: number } | null = null;
let discordState: "unknown" | "on" | "off" = "unknown";

async function refreshPresence() {
  try {
    if (!(await getSession())) {
      playingOn = null;
      refreshPresence();
      return;
    }
    const cfg = await getLauncherConfig();
    const common = {
      largeImageKey: "vyrii",
      largeImageText: t("brand"),
      buttons: cfg.site.startsWith("https://") ? [{ label: t("rpc.button"), url: cfg.site }] : undefined,
    };
    const ok = await discordPresence.set(
      cfg.discordClientId,
      playingOn
        ? {
            ...common,
            details: t("rpc.details", { server: playingOn.server.name }),
            state: t("rpc.state", { version: playingOn.server.minecraft }),
            startTimestamp: playingOn.startedAt,
          }
        : { ...common, details: t("rpc.inLauncher"), state: t("rpc.choosing"), startTimestamp: launcherStartedAt }
    );
    const now = ok ? "on" : "off";
    if (now !== discordState) log("info", ok ? "Discord: статус показано" : "Discord не знайдено (не запущений?)");
    discordState = now;
  } catch (err) {
    if (discordState !== "off") log("warn", "Discord-статус не показано", err);
    discordState = "off";
  }
}

// Якщо Discord ще не запущений або перезапустився — пробуємо знову
setInterval(() => {
  if (!discordPresence.connected) refreshPresence();
}, 20_000).unref();

type Result<T> = ({ ok: true } & T) | { ok: false; error: ReturnType<typeof describe> };

ipcMain.handle("game:play", async (_e, serverId: string): Promise<Result<object>> => {
  if (playing) return { ok: false, error: { code: "busy", message: t("game.alreadyRunning"), detail: "" } };
  if (isUpdating()) return { ok: false, error: { code: "busy", message: t("update.busy"), detail: "" } };
  if (!validId(serverId)) return { ok: false, error: describe(new Error(t("game.serverNotFound"))) };
  playing = true;
  try {
    log("info", `Запуск гри: сервер ${serverId}`);
    const { session, server, inst } = await prepare(serverId, false);

    const settings = getSettings();
    const env = await applyGpuPreference(inst.javaPath, settings.gpu);

    // Сервер одразу в списку «Мережева гра» (першим); помилка тут не заважає запуску
    if (server.address) {
      await ensureServerListed(paths().instance(server.id), server.name, server.address).catch((err) =>
        log("warn", `Не вдалося додати сервер у список гри: ${err instanceof Error ? err.message : err}`)
      );
    }

    send("game:progress", { stage: t("stage.launching") });
    const child = await launch(server, session, inst, {
      memoryMb: getServerSettings(server.id).memoryMb || server.memoryMb || 4096,
      window: settings.window,
      fullscreen: settings.fullscreen,
      gameLang: MINECRAFT_LANG[settings.language],
      env,
    });

    await new Promise<void>((resolve, reject) => {
      child.once("spawn", () => resolve());
      child.once("error", (err) => reject(new LauncherError("java", t("game.javaFailed", { error: err.message }), { cause: err })));
    });

    const startedAt = Date.now();
    send("game:started", { serverId });
    ui()?.hide();
    playingOn = { server, startedAt };
    refreshPresence();

    child.once("exit", async (code, signal) => {
      playing = false;
      playingOn = null;
      // Гравець закрив вікно лаунчера під час гри — після гри лаунчер просто завершується
      if (!ui()) {
        log("info", `Гру закрито (код ${code ?? signal}), вікно лаунчера було закрите — виходжу`);
        discordPresence.close();
        app.quit();
        return;
      }
      refreshPresence();
      ui()?.show();
      const gameDir = paths().instance(server.id);
      // Аварійне завершення: не 0 (закрили гру звичайно) і не примусове закриття (code === null)
      if (code !== 0 && code !== null) {
        lastCrashReport = await newestCrashReport(gameDir, startedAt - 1000);
        const hint = await crashHint(path.join(gameDir, "launcher-log.txt"));
        log("error", `Гра на сервері ${server.id} завершилася з кодом ${code} (${hint})`);
        send("game:exited", { code, serverId: server.id, crash: { hint, hasReport: !!lastCrashReport } });
      } else {
        log("info", `Гру закрито (код ${code ?? signal})`);
        send("game:exited", { code: 0, serverId: server.id, crash: null });
      }
    });
    return { ok: true };
  } catch (err) {
    playing = false;
    log("error", `Не вдалося запустити гру (${serverId}):`, err);
    return { ok: false, error: describe(err) };
  }
});

/** «Перевірити файли»: звірити всі файли гри та збірки й перекачати пошкоджені */
ipcMain.handle("game:verify", async (_e, serverId: string): Promise<Result<{ fixed: number }>> => {
  if (playing) return { ok: false, error: { code: "busy", message: t("srv.busy"), detail: "" } };
  if (isUpdating()) return { ok: false, error: { code: "busy", message: t("update.busy"), detail: "" } };
  if (!validId(serverId)) return { ok: false, error: describe(new Error(t("game.serverNotFound"))) };
  playing = true;
  try {
    log("info", `Перевірка файлів: сервер ${serverId}`);
    const { fixed } = await prepare(serverId, true);
    log("info", `Перевірка файлів завершена: виправлено ${fixed}`);
    return { ok: true, fixed };
  } catch (err) {
    log("error", `Перевірка файлів не вдалася (${serverId}):`, err);
    return { ok: false, error: describe(err) };
  } finally {
    playing = false;
  }
});

// ── Запуск застосунку ──────────────────────────────────────────────────────

// Лише одна копія лаунчера
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // Лаунчер відкрили ще раз: показуємо вікно, а якщо його закрили під час гри — створюємо нове
  app.on("second-instance", () => {
    if (!ui()) createWindow();
    ui()?.show();
    ui()?.focus();
  });
  app.whenReady().then(createWindow);
  app.on("before-quit", () => discordPresence.close());
  app.on("window-all-closed", () => {
    if (!playing) app.quit();
  });
}
