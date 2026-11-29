// Завантаження Java. Беремо ті самі збірки Java, які використовує офіційний лаунчер Mojang,
// тож гравцям не треба нічого встановлювати самим.

import fsp from "node:fs/promises";
import path from "node:path";
import { downloadAll, getJson, hashFile, type DlOptions, type DlTask, type Progress } from "./net";
import { extractZip } from "./zip";
import { LauncherError } from "./errors";
import { paths } from "./config";
import { t } from "./i18n";

const JAVA_INDEX =
  "https://launchermeta.mojang.com/v1/products/java-runtime/2ec0cc96c44e5a76b9c8b7c39df7210883d12871/all.json";

function platformKey(): string {
  const { platform, arch } = process;
  if (platform === "win32") return arch === "arm64" ? "windows-arm64" : arch === "ia32" ? "windows-x86" : "windows-x64";
  if (platform === "darwin") return arch === "arm64" ? "mac-os-arm64" : "mac-os";
  return arch === "ia32" ? "linux-i386" : "linux";
}

interface RuntimeFile {
  type: "file" | "directory" | "link";
  executable?: boolean;
  downloads?: { raw: { url: string; sha1: string; size: number } };
}

/** Встановити потрібну Java (component — з опису версії Minecraft, напр. "java-runtime-delta"). Повертає шлях до java. */
export async function ensureJava(component: string, onProgress?: Progress, opts: DlOptions = {}): Promise<string> {
  const dir = path.join(paths().runtime, component);
  const index = await getJson<Record<string, Record<string, { manifest: { url: string } }[]>>>(JAVA_INDEX);
  const entry = index[platformKey()]?.[component]?.[0];
  if (!entry) throw new Error(t("err.javaUnavailable", { component, platform: platformKey() }));

  const manifest = await getJson<{ files: Record<string, RuntimeFile> }>(entry.manifest.url);
  const tasks: DlTask[] = [];
  const executables: string[] = [];
  for (const [rel, f] of Object.entries(manifest.files)) {
    const dest = path.join(dir, rel);
    if (f.type === "directory") await fsp.mkdir(dest, { recursive: true });
    else if (f.type === "file" && f.downloads) {
      tasks.push({ url: f.downloads.raw.url, dest, sha1: f.downloads.raw.sha1, size: f.downloads.raw.size });
      if (f.executable) executables.push(dest);
    }
    // "link" (символьні посилання) потрібні лише на macOS/Linux — поки пропускаємо
  }
  await downloadAll(tasks, onProgress, opts);
  if (process.platform !== "win32") await Promise.all(executables.map((f) => fsp.chmod(f, 0o755)));

  if (process.platform === "win32") return path.join(dir, "bin", "javaw.exe");
  if (process.platform === "darwin") return path.join(dir, "jre.bundle", "Contents", "Home", "bin", "java");
  return path.join(dir, "bin", "java");
}

// ── Java 8 для старих версій (1.16 і нижче) ────────────────────────────────
// Java 8 від Mojang (jre-legacy) — збірка 2015 року: вона не довіряє сучасним сертифікатам
// (зокрема Cloudflare, через який працює vyrii.net), і вхід через Vyrii у грі не спрацює.
// Тому на Windows беремо свіжу Java 8 від Eclipse Temurin (офіційні збірки Adoptium).

const ADOPTIUM = "https://api.adoptium.net/v3/assets/latest/8/hotspot";

interface AdoptiumAsset {
  release_name: string;
  binary: { package: { link: string; checksum: string; size: number; name: string } };
}

async function findJava(dir: string): Promise<string | null> {
  try {
    for (const top of await fsp.readdir(dir)) {
      const exe = path.join(dir, top, "bin", "javaw.exe");
      if (await fsp.stat(exe).then(() => true, () => false)) return exe;
    }
  } catch {
    /* ще не встановлено */
  }
  return null;
}

/** Встановити Java 8 (Temurin) і повернути шлях до javaw.exe. Не на Windows — Java від Mojang. */
export async function ensureJava8(onProgress?: Progress, opts: DlOptions = {}): Promise<string> {
  const arch = process.arch === "ia32" ? "x86" : process.arch === "x64" ? "x64" : null;
  if (process.platform !== "win32" || !arch) return ensureJava("jre-legacy", onProgress, opts);

  const base = path.join(paths().runtime, `temurin-8-${arch}`);
  const ready = path.join(base, ".ready");
  const installed = await fsp.readFile(ready, "utf8").catch(() => "");

  let asset: AdoptiumAsset | undefined;
  try {
    const list = await getJson<AdoptiumAsset[]>(`${ADOPTIUM}?architecture=${arch}&image_type=jre&os=windows&vendor=eclipse`);
    asset = list.find((a) => a.binary?.package?.link?.endsWith(".zip"));
  } catch (err) {
    // Немає зв'язку з Adoptium — якщо Java вже є, граємо на ній
    const existing = installed ? await findJava(path.join(base, installed.trim())) : null;
    if (existing) return existing;
    throw err;
  }
  if (!asset) throw new Error(t("err.javaUnavailable", { component: "temurin-8", platform: platformKey() }));

  const release = asset.release_name.replace(/[^A-Za-z0-9._-]/g, "");
  const dir = path.join(base, release);
  if (installed.trim() === release && !opts.verify) {
    const exe = await findJava(dir);
    if (exe) return exe;
  }

  // Завантажуємо архів, перевіряємо SHA-256 і розпаковуємо
  const pkg = asset.binary.package;
  const zipFile = path.join(base, pkg.name.replace(/[^A-Za-z0-9._-]/g, ""));
  await downloadAll([{ url: pkg.link, dest: zipFile, size: pkg.size }], onProgress, opts);
  if ((await hashFile(zipFile, "sha256")) !== pkg.checksum.toLowerCase()) {
    await fsp.rm(zipFile, { force: true });
    throw new LauncherError("corrupt", t("err.corrupt"));
  }
  await fsp.rm(dir, { recursive: true, force: true });
  await extractZip(await fsp.readFile(zipFile), dir);
  await fsp.rm(zipFile, { force: true });
  const exe = await findJava(dir);
  if (!exe) throw new LauncherError("java", t("game.javaFailed", { error: "javaw.exe not found" }));
  await fsp.writeFile(ready, release);

  // Старі версії Temurin прибираємо, щоб не займали місце
  for (const name of await fsp.readdir(base)) {
    if (name !== release && name !== ".ready") await fsp.rm(path.join(base, name), { recursive: true, force: true });
  }
  return exe;
}
