// Статус у Discord: «Грає в Vyrii — Сервер: …» (Rich Presence).
//
// Discord на комп'ютері гравця слухає локальний канал (named pipe) discord-ipc-N.
// Лаунчер підключається до нього, представляється ID нашого Discord-застосунку
// і передає, у що гравець грає. Якщо Discord не запущений — тихо нічого не робимо.
//
// Картинка в статусі береться з Discord Developer Portal → твій застосунок → Rich Presence →
// Art Assets: завантаж туди іконку з назвою "vyrii".

import net from "node:net";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { log } from "./log";

const OP_HANDSHAKE = 0;
const OP_FRAME = 1;
const OP_CLOSE = 2;
const OP_PING = 3;
const OP_PONG = 4;

export interface Activity {
  details?: string;
  state?: string;
  startTimestamp?: number;
  largeImageKey?: string;
  largeImageText?: string;
  buttons?: { label: string; url: string }[];
}

function pipePath(n: number): string {
  if (process.platform === "win32") return `\\\\?\\pipe\\discord-ipc-${n}`;
  const dir = process.env.XDG_RUNTIME_DIR || process.env.TMPDIR || process.env.TMP || process.env.TEMP || os.tmpdir();
  return path.join(dir, `discord-ipc-${n}`);
}

function encode(op: number, data: unknown): Buffer {
  const json = Buffer.from(JSON.stringify(data), "utf8");
  const header = Buffer.alloc(8);
  header.writeInt32LE(op, 0);
  header.writeInt32LE(json.length, 4);
  return Buffer.concat([header, json]);
}

/** Спробувати підключитися до каналу n (0…9) */
function connectPipe(n: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(pipePath(n));
    const fail = (err: Error) => {
      sock.destroy();
      reject(err);
    };
    sock.once("connect", () => {
      sock.off("error", fail);
      resolve(sock);
    });
    sock.once("error", fail);
  });
}

class DiscordPresence {
  private sock: net.Socket | null = null;
  private ready: Promise<boolean> | null = null;
  private clientId = "";
  private buffer = Buffer.alloc(0);

  /** Підключитися (якщо ще ні). true — Discord на зв'язку. */
  private connect(clientId: string): Promise<boolean> {
    if (this.ready && this.clientId === clientId) return this.ready;
    this.close();
    this.clientId = clientId;
    this.ready = (async () => {
      for (let n = 0; n < 10; n++) {
        let sock: net.Socket;
        try {
          sock = await connectPipe(n);
        } catch {
          continue;
        }
        const ok = await new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), 5000);
          this.sock = sock;
          this.buffer = Buffer.alloc(0);
          sock.on("data", (chunk: Buffer) => this.onData(chunk, () => {
            clearTimeout(timer);
            resolve(true);
          }));
          sock.on("error", () => {});
          sock.on("close", () => {
            clearTimeout(timer);
            if (this.sock === sock) {
              this.sock = null;
              this.ready = null;
            }
            resolve(false);
          });
          sock.write(encode(OP_HANDSHAKE, { v: 1, client_id: clientId }));
        });
        if (ok) return true;
        sock.destroy();
      }
      this.sock = null;
      this.ready = null;
      return false;
    })();
    return this.ready;
  }

  private onData(chunk: Buffer, onReady: () => void) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 8) {
      const op = this.buffer.readInt32LE(0);
      const len = this.buffer.readInt32LE(4);
      if (this.buffer.length < 8 + len) return;
      const body = this.buffer.subarray(8, 8 + len);
      this.buffer = this.buffer.subarray(8 + len);
      let msg: { evt?: string; cmd?: string; data?: { message?: string } } = {};
      try {
        msg = JSON.parse(body.toString("utf8"));
      } catch {
        /* пошкоджене повідомлення — пропускаємо */
      }
      if (op === OP_PING) this.sock?.write(encode(OP_PONG, msg));
      else if (op === OP_CLOSE) this.close();
      else if (op === OP_FRAME) {
        if (msg.evt === "READY") onReady();
        else if (msg.evt === "ERROR") log("warn", "Discord:", msg.data?.message ?? "помилка");
      }
    }
  }

  private send(activity: Record<string, unknown> | null) {
    this.sock?.write(
      encode(OP_FRAME, {
        cmd: "SET_ACTIVITY",
        args: activity ? { pid: process.pid, activity } : { pid: process.pid },
        nonce: randomUUID(),
      })
    );
  }

  /** Чи є зв'язок з Discord */
  get connected() {
    return this.sock !== null && this.ready !== null;
  }

  /** Показати статус «Грає…». true — Discord отримав його. */
  async set(clientId: string, a: Activity): Promise<boolean> {
    if (!/^\d{5,25}$/.test(clientId)) return false;
    try {
      if (!(await this.connect(clientId))) return false;
      this.send({
        type: 0,
        details: a.details?.slice(0, 128),
        state: a.state?.slice(0, 128),
        timestamps: a.startTimestamp ? { start: a.startTimestamp } : undefined,
        assets: a.largeImageKey ? { large_image: a.largeImageKey, large_text: a.largeImageText?.slice(0, 128) } : undefined,
        buttons: a.buttons?.slice(0, 2).map((b) => ({ label: b.label.slice(0, 32), url: b.url })),
        instance: false,
      });
      return true;
    } catch (err) {
      log("warn", "Discord: не вдалося показати статус", err);
      return false;
    }
  }

  /** Прибрати статус */
  clear() {
    try {
      this.send(null);
    } catch {
      /* Discord уже закрито */
    }
  }

  close() {
    this.sock?.destroy();
    this.sock = null;
    this.ready = null;
  }
}

export const discordPresence = new DiscordPresence();
