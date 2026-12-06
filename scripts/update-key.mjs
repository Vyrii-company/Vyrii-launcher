// Вписує в лаунчер відкритий ключ для перевірки підпису оновлень (src-tauri/update-key.pem).
// Запускається сам перед кожним збиранням (npm run build).
//
// Секретний ключ НЕ зберігається в цьому репозиторії. Скрипт шукає його:
//   • у змінній середовища VYRII_UPDATE_KEY (шлях до .pem), або
//   • у ../keys/update-signing.pem (поруч із папкою лаунчера).
// Якщо ключа немає (наприклад, ти збираєш свою версію з GitHub) — лишається відкритий ключ,
// що вже є у файлі, і збирання продовжується.
//
// Writes the public update-verification key into src-tauri/update-key.pem before each build.
// The private signing key is never part of this repository.

import { createPrivateKey, createPublicKey } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const LAUNCHER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const KEY_FILE = process.env.VYRII_UPDATE_KEY || path.join(LAUNCHER, "..", "keys", "update-signing.pem");
const OUT_FILE = path.join(LAUNCHER, "src-tauri", "update-key.pem");

if (!existsSync(KEY_FILE)) {
  console.log("ℹ️  Ключ підпису оновлень не знайдено — лишаю відкритий ключ, що вже є в update-key.pem.");
  process.exit(0);
}

const publicPem = String(createPublicKey(createPrivateKey(readFileSync(KEY_FILE))).export({ type: "spki", format: "pem" })).trim() + "\n";
const old = existsSync(OUT_FILE) ? readFileSync(OUT_FILE, "utf8") : "";
if (old.replace(/\r\n/g, "\n") !== publicPem) writeFileSync(OUT_FILE, publicPem);
