// Вписує в лаунчер відкритий ключ для перевірки підпису оновлень (src/main/update-key.ts).
// Запускається сам перед кожним збиранням (npm run dist).
//
// Секретний ключ НЕ зберігається в цьому репозиторії. Скрипт шукає його:
//   • у змінній середовища VYRII_UPDATE_KEY (шлях до .pem), або
//   • у ../keys/update-signing.pem (поруч із папкою лаунчера).
// Якщо ключа немає (наприклад, ти збираєш свою версію з GitHub) — лишається відкритий ключ,
// що вже є у файлі, і збирання продовжується.
//
// Writes the public update-verification key into src/main/update-key.ts before each build.
// The private signing key is never part of this repository.

import { createPrivateKey, createPublicKey } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const LAUNCHER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const KEY_FILE = process.env.VYRII_UPDATE_KEY || path.join(LAUNCHER, "..", "keys", "update-signing.pem");
const OUT_FILE = path.join(LAUNCHER, "src", "main", "update-key.ts");

if (!existsSync(KEY_FILE)) {
  console.log("ℹ️  Ключ підпису оновлень не знайдено — лишаю відкритий ключ, що вже є в update-key.ts.");
  process.exit(0);
}

const publicPem = createPublicKey(createPrivateKey(readFileSync(KEY_FILE))).export({ type: "spki", format: "pem" });
const content = `// Цей файл створюється автоматично (scripts/update-key.mjs) — не редагуй його вручну.
// Відкритий ключ для перевірки підпису оновлень лаунчера. Він не секретний.
export const UPDATE_PUBLIC_KEY = ${JSON.stringify(String(publicPem).trim())};
`;
const old = existsSync(OUT_FILE) ? readFileSync(OUT_FILE, "utf8") : "";
if (old !== content) writeFileSync(OUT_FILE, content);
