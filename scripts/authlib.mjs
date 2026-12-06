// Готує authlib-injector, який вшивається прямо в лаунчер (src-tauri/resources/authlib-injector.jar).
// Запускається сам перед npm run dev / npm run build.
//
// Навіщо: раніше кожен гравець качав authlib-injector зі стороннього сайту під час гри.
// Якби той сайт зламали, у гру всіх гравців потрапив би чужий код. Тепер файл береться
// ОДИН раз на ПК адміністратора, перевіряється, і далі гравці отримують його лише всередині
// підписаного лаунчера.
//
// Оновити authlib-injector: видали src-tauri/resources/authlib-injector.jar і збери лаунчер знову.
//
// authlib-injector — © yushijinhun, ліцензія AGPL-3.0, код: https://github.com/yushijinhun/authlib-injector

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const LAUNCHER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(LAUNCHER, "src-tauri", "resources", "authlib-injector.jar");
const LATEST = "https://authlib-injector.yushi.moe/artifact/latest.json";

if (existsSync(OUT)) process.exit(0);

const info = await (await fetch(LATEST)).json();
if (!info?.download_url?.startsWith("https://") || !/^[0-9a-f]{64}$/.test(info?.checksums?.sha256 ?? "")) {
  console.error("❌ authlib-injector: дивна відповідь сайту");
  process.exit(1);
}
const res = await fetch(info.download_url);
if (!res.ok) {
  console.error(`❌ authlib-injector: не вдалося завантажити (HTTP ${res.status})`);
  process.exit(1);
}
const jar = Buffer.from(await res.arrayBuffer());
const sha256 = createHash("sha256").update(jar).digest("hex");
if (sha256 !== info.checksums.sha256) {
  console.error("❌ authlib-injector: контрольна сума не збігається — файл пошкоджений або підмінений");
  process.exit(1);
}
mkdirSync(path.dirname(OUT), { recursive: true });
writeFileSync(OUT, jar);
console.log(`✅ authlib-injector ${info.version} вшито в лаунчер (sha256 ${sha256})`);
