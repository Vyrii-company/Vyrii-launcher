// Встановлення та запуск Minecraft: ванільний, з Fabric або зі старим Forge (напр. 1.7.10).
// Forge для старих версій лаунчер бере з нашого бекенду (його готує tools/prepare-forge.mjs).

import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { BACKEND_URL, LAUNCHER_NAME, LAUNCHER_VERSION, paths } from "./config";
import { downloadAll, getJson, mavenPath, type DlOptions, type DlTask, type ProgressInfo } from "./net";
import { ensureJava, ensureJava8 } from "./java";
import { extractZip } from "./zip";
import { LauncherError } from "./errors";
import { ensureAuthlib } from "./authlib";
import type { Session } from "./auth";
import {
  flattenArgs, langCode, mergeVersions, nativeClassifier, rulesAllow, substitute,
  type Artifact, type Library, type VersionJson,
} from "./versions";
import { t } from "./i18n";

const VERSION_MANIFEST = "https://piston-meta.mojang.com/mc/game/version_manifest_v2.json";
const RESOURCES = "https://resources.download.minecraft.net";
const FABRIC_META = "https://meta.fabricmc.net/v2";

export interface GameServer {
  id: string;
  name: string;
  minecraft: string;
  /** "vanilla", "fabric" або "forge" (регістр не важливий) */
  loader: { type: string; version?: string };
  address?: string;
}

/** Повідомлення про хід встановлення для інтерфейсу */
export type Report = (stage: string, p?: ProgressInfo) => void;

// ── Опис версії ────────────────────────────────────────────────────────────

async function vanillaJson(mc: string): Promise<VersionJson> {
  const p = paths();
  const manifest = await getJson<{ versions: { id: string; url: string; sha1: string }[] }>(VERSION_MANIFEST);
  const entry = manifest.versions.find((v) => v.id === mc);
  if (!entry) throw new Error(t("err.versionNotFound", { version: mc }));
  const file = path.join(p.versions, mc, `${mc}.json`);
  await downloadAll([{ url: entry.url, dest: file, sha1: entry.sha1 }]);
  return JSON.parse(await fsp.readFile(file, "utf8")) as VersionJson;
}

async function fabricJson(mc: string, loaderVersion = "latest"): Promise<VersionJson> {
  let v = loaderVersion;
  if (v === "latest") {
    const list = await getJson<{ loader: { version: string; stable: boolean } }[]>(`${FABRIC_META}/versions/loader/${mc}`);
    const pick = list.find((x) => x.loader.stable) ?? list[0];
    if (!pick) throw new Error(t("err.fabricUnsupported", { version: mc }));
    v = pick.loader.version;
  }
  return getJson<VersionJson>(`${FABRIC_META}/versions/loader/${mc}/${v}/profile/json`);
}

/** Forge для старої версії — з нашого бекенду (бібліотеки за старими адресами Forge вже не існують) */
async function forgeJson(server: GameServer, accessToken: string): Promise<VersionJson> {
  const forge = server.loader.version ?? "";
  if (!/^\d+(\.\d+){2,3}$/.test(forge)) throw new LauncherError("unavailable", t("err.forgeNotPrepared"));
  const url = `${BACKEND_URL}/loaders/forge-${server.minecraft}-${forge}/version.json`;
  let res: Response;
  try {
    res = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` }, cache: "no-store" });
  } catch (err) {
    throw new LauncherError("offline", t("err.http", { status: "—", url }), { cause: err });
  }
  if (res.status === 401) throw new LauncherError("auth", t("session.expired"));
  if (res.status === 404) throw new LauncherError("unavailable", t("err.forgeNotPrepared"));
  if (!res.ok) throw new LauncherError("unavailable", t("err.http", { status: res.status, url }));
  return (await res.json()) as VersionJson;
}

// ── LWJGL для старих версій ────────────────────────────────────────────────
// Minecraft до 1.8 іде з LWJGL 2.9.0/2.9.1, чий звук (OpenAL) падає на сучасних Windows
// («Only one OpenAL context…», UnsatisfiedLinkError в AL10). Беремо LWJGL 2.9.4 з опису
// Minecraft 1.12.2 від Mojang (з їхніми контрольними сумами) — так роблять і MultiMC/Prism.

const LWJGL_DONOR = "1.12.2";
const isOldLwjgl = (vj: VersionJson) => vj.libraries.some((l) => /^org\.lwjgl\.lwjgl:lwjgl:2\.9\.[0-3]([.-]|$)/.test(l.name));

async function lwjglDonor(mc: string): Promise<VersionJson | null> {
  return mc === LWJGL_DONOR ? null : vanillaJson(LWJGL_DONOR).catch(() => null);
}

function withNewerLwjgl(vj: VersionJson, donor: VersionJson | null): VersionJson {
  if (!donor || !isOldLwjgl(vj)) return vj;
  const lwjgl = (l: Library) => l.name.startsWith("org.lwjgl.lwjgl:");
  const fresh = donor.libraries.filter(lwjgl);
  if (!fresh.length) return vj;
  return { ...vj, libraries: [...fresh, ...vj.libraries.filter((l) => !lwjgl(l))] };
}

// ── Бібліотеки та ассети ───────────────────────────────────────────────────

/** Файл бібліотеки: повна адреса (відносна — значить з нашого бекенду, тоді з токеном) */
function artifactTask(art: Artifact, librariesDir: string, accessToken?: string): DlTask {
  const own = !/^https?:\/\//.test(art.url);
  return {
    url: own ? `${BACKEND_URL}/${art.url.replace(/^\/+/, "")}` : art.url,
    dest: path.join(librariesDir, art.path),
    sha1: art.sha1,
    size: art.size,
    headers: own && accessToken ? { Authorization: `Bearer ${accessToken}` } : undefined,
  };
}

interface LibTasks {
  /** Для classpath */
  jar?: DlTask;
  /** Нативна частина (старий формат) — розпаковується в папку natives */
  native?: { task: DlTask; exclude: string[] };
}

function libraryTasks(lib: Library, librariesDir: string, accessToken?: string): LibTasks {
  if (!rulesAllow(lib.rules)) return {};
  const out: LibTasks = {};
  const classifier = nativeClassifier(lib);

  if (lib.downloads?.artifact?.url) out.jar = artifactTask(lib.downloads.artifact, librariesDir, accessToken);
  else if (!lib.natives) {
    const rel = mavenPath(lib.name);
    const base = (lib.url ?? "https://libraries.minecraft.net/").replace(/\/?$/, "/");
    out.jar = { url: base + rel, dest: path.join(librariesDir, rel), sha1: lib.sha1, size: lib.size };
  }

  if (classifier) {
    const art = lib.downloads?.classifiers?.[classifier];
    const task = art
      ? artifactTask(art, librariesDir, accessToken)
      : (() => {
          const rel = mavenPath(`${lib.name.split("@")[0]}:${classifier}`);
          const base = (lib.url ?? "https://libraries.minecraft.net/").replace(/\/?$/, "/");
          return { url: base + rel, dest: path.join(librariesDir, rel) };
        })();
    out.native = { task, exclude: lib.extract?.exclude ?? ["META-INF/"] };
  }
  return out;
}

interface AssetIndex {
  objects: Record<string, { hash: string; size: number }>;
  /** Старі версії: файли мають лежати ще й під своїми іменами */
  virtual?: boolean;
  map_to_resources?: boolean;
}

async function assetIndex(vj: VersionJson, assetsDir: string): Promise<AssetIndex | null> {
  const ai = vj.assetIndex;
  if (!ai) return null;
  const idxFile = path.join(assetsDir, "indexes", `${ai.id}.json`);
  await downloadAll([{ url: ai.url, dest: idxFile, sha1: ai.sha1, size: ai.size }]);
  return JSON.parse(await fsp.readFile(idxFile, "utf8")) as AssetIndex;
}

function assetTasks(idx: AssetIndex | null, assetsDir: string): DlTask[] {
  return Object.values(idx?.objects ?? {}).map(({ hash, size }) => ({
    url: `${RESOURCES}/${hash.slice(0, 2)}/${hash}`,
    dest: path.join(assetsDir, "objects", hash.slice(0, 2), hash),
    sha1: hash,
    size,
  }));
}

/** Старі версії шукають звуки й мови за іменами файлів, а не за хешами — розкладаємо копії */
async function placeLegacyAssets(idx: AssetIndex, assetsDir: string, targetDir: string) {
  for (const [name, { hash, size }] of Object.entries(idx.objects)) {
    const dest = path.resolve(targetDir, name);
    if (!dest.startsWith(path.resolve(targetDir) + path.sep)) continue;
    const st = await fsp.stat(dest).catch(() => null);
    if (st?.size === size) continue;
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await fsp.copyFile(path.join(assetsDir, "objects", hash.slice(0, 2), hash), dest);
  }
}

// ── Встановлення ───────────────────────────────────────────────────────────

interface Installed {
  version: VersionJson;
  javaPath: string;
  clientJar: string;
  classpath: string[];
  authlib: string;
  nativesDir: string;
  /** Куди покладено ассети для старих версій (інакше — звичайна папка assets) */
  gameAssets: string;
}

export type InstallOptions = Pick<DlOptions, "verify" | "stats"> & { accessToken?: string };

/** verify — повна перевірка всіх файлів за контрольними сумами (кнопка «Перевірити файли») */
export async function install(server: GameServer, report: Report, opts: InstallOptions = {}): Promise<Installed> {
  const p = paths();
  const dl = { verify: opts.verify, stats: opts.stats };
  const loader = String(server.loader?.type ?? "vanilla").toLowerCase();

  report(t("stage.version"));
  const vanilla = withNewerLwjgl(await vanillaJson(server.minecraft), await lwjglDonor(server.minecraft));
  let version: VersionJson;
  if (loader === "fabric") version = mergeVersions(await fabricJson(server.minecraft, server.loader.version), vanilla);
  else if (loader === "forge") {
    if (!opts.accessToken) throw new LauncherError("auth", t("session.expired"));
    report(t("stage.loader", { loader: "Forge" }));
    version = mergeVersions(await forgeJson(server, opts.accessToken), vanilla);
  } else if (loader === "vanilla") version = vanilla;
  else throw new LauncherError("unknown", t("err.loaderUnknown", { loader: server.loader?.type ?? "?" }));

  // Старі версії (Java 8) — свіжа Java 8, бо стара від Mojang не довіряє сертифікату vyrii.net
  const component = vanilla.javaVersion?.component ?? "jre-legacy";
  const javaPath = component === "jre-legacy" || (vanilla.javaVersion?.majorVersion ?? 8) <= 8
    ? await ensureJava8((pr) => report(t("stage.java"), pr), dl)
    : await ensureJava(component, (pr) => report(t("stage.java"), pr), dl);

  report(t("stage.authlib"));
  const authlib = await ensureAuthlib(opts.verify, opts.stats);

  const clientJar = path.join(p.versions, vanilla.id, `${vanilla.id}.jar`);
  const libs = version.libraries.map((l) => libraryTasks(l, p.libraries, opts.accessToken));
  const jarTasks = libs.flatMap((l) => (l.jar ? [l.jar] : []));
  const natives = libs.flatMap((l) => (l.native ? [l.native] : []));
  const client = vanilla.downloads?.client;
  if (!client) throw new Error(t("err.noClient"));
  await downloadAll(
    [{ url: client.url, dest: clientJar, sha1: client.sha1, size: client.size }, ...jarTasks, ...natives.map((n) => n.task)],
    (pr) => report(t("stage.minecraft"), pr),
    dl
  );

  // Нативні бібліотеки старих версій (LWJGL 2 тощо) розпаковуємо в окрему папку
  const nativesDir = path.join(p.versions, version.id, "natives");
  await fsp.mkdir(nativesDir, { recursive: true });
  for (const n of natives) {
    await extractZip(await fsp.readFile(n.task.dest), nativesDir, (name) => !n.exclude.some((ex) => name.startsWith(ex)));
  }

  const idx = await assetIndex(vanilla, p.assets);
  await downloadAll(assetTasks(idx, p.assets), (pr) => report(t("stage.assets"), pr), dl);
  let gameAssets = p.assets;
  if (idx?.map_to_resources) {
    gameAssets = path.join(p.instance(server.id), "resources");
    await placeLegacyAssets(idx, p.assets, gameAssets);
  } else if (idx?.virtual && vanilla.assetIndex) {
    gameAssets = path.join(p.assets, "virtual", vanilla.assetIndex.id);
    await placeLegacyAssets(idx, p.assets, gameAssets);
  }

  const classpath = [...new Set(jarTasks.map((task) => task.dest))];
  return { version, javaPath, clientJar, classpath, authlib, nativesDir, gameAssets };
}

// ── Запуск ─────────────────────────────────────────────────────────────────

export interface LaunchOptions {
  memoryMb: number;
  /** Свій розмір вікна (null — стандартний) */
  window: { width: number; height: number } | null;
  fullscreen: boolean;
  /** Мова гри для першого запуску (напр. "uk_ua") */
  gameLang: string;
  /** Додаткові змінні середовища (напр. вибір відеокарти на Linux) */
  env: Record<string, string>;
}

export async function launch(
  server: GameServer,
  session: Session,
  inst: Installed,
  opts: LaunchOptions
): Promise<ChildProcess> {
  const p = paths();
  const gameDir = p.instance(server.id);
  const nativesDir = inst.nativesDir;
  await fsp.mkdir(gameDir, { recursive: true });
  await fsp.mkdir(nativesDir, { recursive: true });

  // Перший запуск: одразу ставимо мову гри як у лаунчері (далі гравець змінює її в самій грі)
  const optionsFile = path.join(gameDir, "options.txt");
  if (!fs.existsSync(optionsFile)) await fsp.writeFile(optionsFile, `lang:${langCode(server.minecraft, opts.gameLang)}\n`);

  const vj = inst.version;
  const vars: Record<string, string> = {
    auth_player_name: session.profile.name,
    auth_uuid: session.profile.id,
    auth_access_token: session.accessToken,
    auth_session: session.accessToken,
    clientid: session.clientToken,
    auth_xuid: "0",
    user_type: "mojang",
    user_properties: "{}",
    version_name: vj.id,
    version_type: LAUNCHER_NAME,
    game_directory: gameDir,
    assets_root: p.assets,
    game_assets: inst.gameAssets,
    assets_index_name: vj.assetIndex?.id ?? "",
    natives_directory: nativesDir,
    library_directory: p.libraries,
    classpath_separator: path.delimiter,
    classpath: [...inst.classpath, inst.clientJar].join(path.delimiter),
    launcher_name: LAUNCHER_NAME,
    launcher_version: LAUNCHER_VERSION,
    resolution_width: String(opts.window?.width ?? 854),
    resolution_height: String(opts.window?.height ?? 480),
  };
  const features = { has_custom_resolution: !!opts.window && !opts.fullscreen };

  const jvm = vj.arguments?.jvm
    ? flattenArgs(vj.arguments.jvm, features)
    : ["-Djava.library.path=${natives_directory}", "-cp", "${classpath}"];
  const game = vj.arguments?.game
    ? flattenArgs(vj.arguments.game, features)
    : (vj.minecraftArguments ?? "").split(" ").filter(Boolean);
  // Старий формат аргументів не знає про розмір вікна — додаємо самі
  if (!vj.arguments?.game && opts.window && !opts.fullscreen) {
    game.push("--width", String(opts.window.width), "--height", String(opts.window.height));
  }
  // Forge 1.7.10: не зупинятися через «змінений» файл гри (лаунчер ставить його сам, з Mojang)
  const legacyForge = vj.forge ? ["-Dfml.ignoreInvalidMinecraftCertificates=true", "-Dfml.ignorePatchDiscrepancies=true"] : [];

  const args = [
    `-javaagent:${inst.authlib}=${BACKEND_URL}/api/yggdrasil/`,
    `-Xmx${opts.memoryMb}M`,
    `-Xms${Math.min(opts.memoryMb, 1024)}M`,
    ...legacyForge,
    ...substitute(jvm, vars),
    vj.mainClass,
    ...substitute(game, vars),
    ...(opts.fullscreen ? ["--fullscreen"] : []),
  ];

  // Журнал запуску (токен приховуємо)
  const log = fs.createWriteStream(path.join(gameDir, "launcher-log.txt"));
  const shown = args.map((a) => (a === session.accessToken ? "<токен приховано>" : a));
  log.write(`> ${inst.javaPath} ${shown.join(" ")}\n\n`);

  const child = spawn(inst.javaPath, args, {
    cwd: gameDir,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...opts.env },
  });
  child.stdout?.pipe(log, { end: false });
  child.stderr?.pipe(log, { end: false });
  child.on("exit", (code) => {
    log.end(`\n[Гра завершилася з кодом ${code}]\n`);
  });
  return child;
}
