// Discord status: "Playing Vyrii — Server: …" (Rich Presence).
//
// Discord on the player's computer listens on a local channel (named pipe) discord-ipc-N.
// The launcher connects, introduces itself with our Discord application ID
// and tells what the player is playing. If Discord isn't running — quietly do nothing.
//
// The picture in the status comes from Discord Developer Portal → your app → Rich Presence →
// Art Assets: upload an icon named "vyrii" there.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use rand::RngCore;
use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadHalf, WriteHalf};
use tokio::sync::Mutex;

use crate::log;

const OP_HANDSHAKE: i32 = 0;
const OP_FRAME: i32 = 1;
const OP_CLOSE: i32 = 2;
const OP_PING: i32 = 3;
const OP_PONG: i32 = 4;

#[derive(Default, Clone)]
pub struct Activity {
    pub details: Option<String>,
    pub state: Option<String>,
    /// Milliseconds since 1970
    pub start_timestamp: Option<i64>,
    pub large_image_key: Option<String>,
    pub large_image_text: Option<String>,
    pub buttons: Vec<(String, String)>,
}

trait Pipe: AsyncRead + AsyncWrite + Send + Unpin {}
impl<T: AsyncRead + AsyncWrite + Send + Unpin> Pipe for T {}
type BoxPipe = Box<dyn Pipe>;

fn encode(op: i32, data: &Value) -> Vec<u8> {
    let body = data.to_string().into_bytes();
    let mut out = Vec::with_capacity(8 + body.len());
    out.extend_from_slice(&op.to_le_bytes());
    out.extend_from_slice(&(body.len() as i32).to_le_bytes());
    out.extend_from_slice(&body);
    out
}

async fn read_frame(r: &mut ReadHalf<BoxPipe>) -> std::io::Result<(i32, Value)> {
    let mut head = [0u8; 8];
    r.read_exact(&mut head).await?;
    let op = i32::from_le_bytes([head[0], head[1], head[2], head[3]]);
    let len = i32::from_le_bytes([head[4], head[5], head[6], head[7]]).max(0) as usize;
    let mut body = vec![0u8; len];
    r.read_exact(&mut body).await?;
    Ok((op, serde_json::from_slice(&body).unwrap_or(Value::Null)))
}

#[cfg(windows)]
async fn open_pipe(n: u32) -> std::io::Result<BoxPipe> {
    let p = tokio::net::windows::named_pipe::ClientOptions::new().open(format!(r"\\.\pipe\discord-ipc-{n}"))?;
    Ok(Box::new(p))
}

#[cfg(unix)]
async fn open_pipe(n: u32) -> std::io::Result<BoxPipe> {
    let dir = ["XDG_RUNTIME_DIR", "TMPDIR", "TMP", "TEMP"]
        .iter()
        .find_map(|k| std::env::var(k).ok())
        .unwrap_or_else(|| "/tmp".into());
    let s = tokio::net::UnixStream::connect(std::path::Path::new(&dir).join(format!("discord-ipc-{n}"))).await?;
    Ok(Box::new(s))
}

struct Conn {
    client_id: String,
    writer: Arc<Mutex<WriteHalf<BoxPipe>>>,
    generation: u64,
}

pub struct DiscordPresence {
    conn: Mutex<Option<Conn>>,
    /// Generation of the live connection (0 — none). The reader of an old connection doesn't touch a new one.
    alive: AtomicU64,
    next_gen: AtomicU64,
}

pub static DISCORD: LazyLock<DiscordPresence> =
    LazyLock::new(|| DiscordPresence { conn: Mutex::new(None), alive: AtomicU64::new(0), next_gen: AtomicU64::new(1) });

fn nonce() -> String {
    let mut b = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut b);
    hex::encode(b)
}

/// Try to connect to channel n and do the handshake. Returns the halves after READY.
async fn handshake(n: u32, client_id: &str) -> Option<(ReadHalf<BoxPipe>, WriteHalf<BoxPipe>)> {
    let pipe = open_pipe(n).await.ok()?;
    let (mut r, mut w) = tokio::io::split(pipe);
    w.write_all(&encode(OP_HANDSHAKE, &json!({ "v": 1, "client_id": client_id }))).await.ok()?;
    let wait = async {
        loop {
            let (op, msg) = read_frame(&mut r).await.ok()?;
            match op {
                OP_FRAME if msg["evt"] == "READY" => return Some(()),
                OP_CLOSE => return None,
                OP_PING => {
                    let _ = w.write_all(&encode(OP_PONG, &msg)).await;
                }
                _ => {}
            }
        }
    };
    tokio::time::timeout(Duration::from_secs(5), wait).await.ok()??;
    Some((r, w))
}

impl DiscordPresence {
    /// Is there a connection to Discord
    pub fn connected(&self) -> bool {
        self.alive.load(Ordering::SeqCst) != 0
    }

    /// Connect (if not yet). true — Discord is there.
    async fn ensure(&'static self, client_id: &str) -> bool {
        let mut conn = self.conn.lock().await;
        if let Some(c) = conn.as_ref() {
            if c.client_id == client_id && self.alive.load(Ordering::SeqCst) == c.generation {
                return true;
            }
        }
        *conn = None;
        self.alive.store(0, Ordering::SeqCst);
        for n in 0..10 {
            let Some((mut r, w)) = handshake(n, client_id).await else { continue };
            let generation = self.next_gen.fetch_add(1, Ordering::SeqCst);
            let writer = Arc::new(Mutex::new(w));
            self.alive.store(generation, Ordering::SeqCst);
            *conn = Some(Conn { client_id: client_id.to_string(), writer: writer.clone(), generation });
            // Reader: answers pings, notices when Discord closes
            tokio::spawn(async move {
                loop {
                    match read_frame(&mut r).await {
                        Ok((OP_PING, msg)) => {
                            let _ = writer.lock().await.write_all(&encode(OP_PONG, &msg)).await;
                        }
                        Ok((OP_FRAME, msg)) if msg["evt"] == "ERROR" => {
                            log::warn(format!("Discord: {}", msg["data"]["message"].as_str().unwrap_or("помилка")));
                        }
                        Ok((OP_CLOSE, _)) | Err(_) => break,
                        Ok(_) => {}
                    }
                }
                let _ = self.alive.compare_exchange(generation, 0, Ordering::SeqCst, Ordering::SeqCst);
            });
            return true;
        }
        false
    }

    async fn send(&self, activity: Option<Value>) -> bool {
        let conn = self.conn.lock().await;
        let Some(c) = conn.as_ref() else { return false };
        if self.alive.load(Ordering::SeqCst) != c.generation {
            return false;
        }
        let pid = std::process::id();
        let args = match activity {
            Some(a) => json!({ "pid": pid, "activity": a }),
            None => json!({ "pid": pid }),
        };
        let frame = encode(OP_FRAME, &json!({ "cmd": "SET_ACTIVITY", "args": args, "nonce": nonce() }));
        let ok = c.writer.lock().await.write_all(&frame).await.is_ok();
        ok
    }

    /// Show the "Playing…" status. true — Discord received it.
    pub async fn set(&'static self, client_id: &str, a: &Activity) -> bool {
        let valid = client_id.len() >= 5 && client_id.len() <= 25 && client_id.bytes().all(|b| b.is_ascii_digit());
        if !valid || !self.ensure(client_id).await {
            return false;
        }
        let cut = |s: &Option<String>, n: usize| s.as_ref().map(|x| x.chars().take(n).collect::<String>());
        let mut act = json!({ "type": 0, "instance": false });
        if let Some(d) = cut(&a.details, 128) {
            act["details"] = json!(d);
        }
        if let Some(s) = cut(&a.state, 128) {
            act["state"] = json!(s);
        }
        if let Some(ts) = a.start_timestamp {
            act["timestamps"] = json!({ "start": ts });
        }
        if let Some(k) = &a.large_image_key {
            act["assets"] = json!({ "large_image": k, "large_text": cut(&a.large_image_text, 128) });
        }
        if !a.buttons.is_empty() {
            let b: Vec<Value> = a
                .buttons
                .iter()
                .take(2)
                .map(|(label, url)| json!({ "label": label.chars().take(32).collect::<String>(), "url": url }))
                .collect();
            act["buttons"] = json!(b);
        }
        self.send(Some(act)).await
    }

    /// Remove the status
    pub async fn clear(&self) {
        let _ = self.send(None).await;
    }

    pub async fn close(&self) {
        *self.conn.lock().await = None;
        self.alive.store(0, Ordering::SeqCst);
    }
}
