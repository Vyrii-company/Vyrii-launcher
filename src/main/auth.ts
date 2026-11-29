// Вхід через Discord і збереження сесії гравця.
//
// 1. Запускаємо локальний сервер на 127.0.0.1 (випадковий порт).
// 2. Відкриваємо в браузері сторінку бекенду /launcher/login.
// 3. Гравець натискає «Дозволити» → браузер повертається на наш локальний сервер з кодом.
// 4. Обмінюємо код на токен гри (з PKCE — без нашого verifier код марний).
// 5. Зберігаємо токен зашифрованим (Windows шифрує його під твій обліковий запис).

import { app, safeStorage, shell } from "electron";
import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import fsp from "node:fs/promises";
import path from "node:path";
import { BACKEND_URL } from "./config";
import { t } from "./i18n";

export interface Session {
  accessToken: string;
  clientToken: string;
  profile: { id: string; name: string };
  user: { discordName: string; avatarUrl: string };
}

const b64url = (buf: Buffer) => buf.toString("base64url");
const sessionFile = () => path.join(app.getPath("userData"), "session.bin");
const YGG = `${BACKEND_URL}/api/yggdrasil`;

let current: Session | null = null;

// ── Збереження ─────────────────────────────────────────────────────────────

async function save(s: Session | null): Promise<void> {
  current = s;
  if (!s) {
    await fsp.rm(sessionFile(), { force: true });
    return;
  }
  const json = JSON.stringify(s);
  const data = safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(json) : Buffer.from(json, "utf8");
  await fsp.writeFile(sessionFile(), data);
}

async function load(): Promise<Session | null> {
  try {
    const data = await fsp.readFile(sessionFile());
    const json = safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(data) : data.toString("utf8");
    return JSON.parse(json) as Session;
  } catch {
    return null;
  }
}

// ── Перевірка / оновлення токена ───────────────────────────────────────────

async function post(url: string, body: unknown): Promise<Response> {
  return fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

/**
 * Повертає дійсну сесію або null (треба увійти знову).
 * Якщо токен застарів — оновлює його.
 * Якщо бекенд недоступний — кидає помилку (щоб не «розлогінювати» гравця через збій мережі).
 */
export async function getSession(): Promise<Session | null> {
  const s = current ?? (await load());
  if (!s) return null;

  const v = await post(`${YGG}/authserver/validate`, { accessToken: s.accessToken, clientToken: s.clientToken });
  if (v.status === 204) {
    current = s;
    return s;
  }
  if (v.status !== 403) throw new Error(t("auth.unavailable", { status: v.status }));

  const r = await post(`${YGG}/authserver/refresh`, { accessToken: s.accessToken, clientToken: s.clientToken });
  if (r.status === 403) {
    await save(null);
    return null;
  }
  if (!r.ok) throw new Error(t("auth.unavailable", { status: r.status }));
  const data = (await r.json()) as { accessToken: string; clientToken: string; selectedProfile: Session["profile"] };
  const updated: Session = { ...s, accessToken: data.accessToken, clientToken: data.clientToken, profile: data.selectedProfile };
  await save(updated);
  return updated;
}

// ── Вхід ───────────────────────────────────────────────────────────────────

const donePage = (ok: boolean, text: string) => `<!DOCTYPE html><html><head><meta charset="utf-8">
<title>Лаунчер</title><style>body{font-family:system-ui,sans-serif;background:#12141a;color:#e8e8ee;
display:grid;place-items:center;height:100vh;margin:0}div{text-align:center}h1{font-size:22px}</style></head>
<body><div><h1>${ok ? "✅" : "❌"} ${text}</h1><p>${t("auth.pageClose")}</p></div></body></html>`;

let loginInProgress: Promise<Session> | null = null;

export function login(): Promise<Session> {
  if (!loginInProgress) loginInProgress = doLogin().finally(() => (loginInProgress = null));
  return loginInProgress;
}

function doLogin(): Promise<Session> {
  const state = b64url(randomBytes(16));
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());

  return new Promise<Session>((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== "/callback") {
        res.writeHead(404).end();
        return;
      }
      const finish = (ok: boolean, text: string) => {
        res.writeHead(ok ? 200 : 400, { "Content-Type": "text/html; charset=utf-8" }).end(donePage(ok, text));
        clearTimeout(timer);
        server.close();
      };
      if (url.searchParams.get("state") !== state || !url.searchParams.get("code")) {
        finish(false, t("auth.pageFail"));
        return reject(new Error(t("auth.badResponse")));
      }
      try {
        const r = await post(`${BACKEND_URL}/launcher/token`, { code: url.searchParams.get("code"), code_verifier: verifier });
        if (!r.ok) throw new Error(t("auth.rejected", { status: r.status }));
        const d = (await r.json()) as {
          accessToken: string; clientToken: string; selectedProfile: Session["profile"]; user: Session["user"];
        };
        const s: Session = { accessToken: d.accessToken, clientToken: d.clientToken, profile: d.selectedProfile, user: d.user };
        await save(s);
        finish(true, t("auth.pageOk", { name: s.profile.name }));
        resolve(s);
      } catch (err) {
        finish(false, t("auth.pageFail"));
        reject(err);
      }
    });

    // Якщо гравець не завершив вхід за 5 хвилин — скасовуємо
    const timer = setTimeout(() => {
      server.close();
      reject(new Error(t("auth.timeout")));
    }, 5 * 60_000);

    server.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      const q = new URLSearchParams({ port: String(port), state, code_challenge: challenge, code_challenge_method: "S256" });
      shell.openExternal(`${BACKEND_URL}/launcher/login?${q}`);
    });
  });
}

export async function logout(): Promise<void> {
  const s = current ?? (await load());
  if (s) await post(`${YGG}/authserver/invalidate`, { accessToken: s.accessToken }).catch(() => {});
  await save(null);
}
