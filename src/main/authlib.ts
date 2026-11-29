// authlib-injector — невелика бібліотека, яка «перенаправляє» гру з серверів Mojang на наш бекенд.
// https://github.com/yushijinhun/authlib-injector

import fsp from "node:fs/promises";
import path from "node:path";
import { getJson, hashFile } from "./net";
import { paths } from "./config";
import { t } from "./i18n";
import { LauncherError } from "./errors";

const LATEST = "https://authlib-injector.yushi.moe/artifact/latest.json";

/** Завантажити authlib-injector, якщо його ще немає. verify — звірити наявний файл і перекачати, якщо зіпсований. */
export async function ensureAuthlib(verify = false, stats?: { downloaded: number }): Promise<string> {
  const dest = paths().authlib;
  let exists = false;
  try {
    await fsp.access(dest);
    exists = true;
  } catch {
    /* немає — завантажуємо */
  }
  if (exists && !verify) return dest;

  const info = await getJson<{ download_url: string; checksums: { sha256: string } }>(LATEST);
  if (exists && (await hashFile(dest, "sha256")) === info.checksums.sha256) return dest;

  let res: Response;
  try {
    res = await fetch(info.download_url);
  } catch (err) {
    throw new LauncherError("offline", t("err.authlibDownload", { status: "—" }), { cause: err });
  }
  if (!res.ok) throw new LauncherError("unavailable", t("err.authlibDownload", { status: res.status }));
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.part`;
  await fsp.writeFile(tmp, Buffer.from(await res.arrayBuffer()));
  if ((await hashFile(tmp, "sha256")) !== info.checksums.sha256) {
    await fsp.rm(tmp, { force: true });
    throw new LauncherError("corrupt", t("err.authlibCorrupt"));
  }
  await fsp.rename(tmp, dest);
  if (stats) stats.downloaded++;
  return dest;
}
