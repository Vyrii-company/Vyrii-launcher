// Login via Discord and keeping the player's session.
//
// 1. Start a local server on 127.0.0.1 (random port).
// 2. Open the backend page /launcher/login in the browser.
// 3. The player presses "Allow" → the browser returns to our local server with a code.
// 4. Exchange the code for a game token (with PKCE — without our verifier the code is useless).
// 5. Save the token encrypted (Windows encrypts it for your user account).

use std::sync::Mutex;
use std::time::{Duration, Instant};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::config::{backend, user_data};
use crate::errors::{Code, LErr, LResult};
use crate::i18n::{t, tv};
use crate::net::HTTP;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Profile {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct User {
    #[serde(default)]
    pub discord_name: String,
    #[serde(default)]
    pub avatar_url: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub access_token: String,
    pub client_token: String,
    pub profile: Profile,
    pub user: User,
}

static CURRENT: Mutex<Option<Session>> = Mutex::new(None);
/// When the server last confirmed the session (check, refresh or login).
/// For a few minutes after that the session is trusted without asking again — fewer requests to the backend.
static CONFIRMED_AT: Mutex<Option<Instant>> = Mutex::new(None);
const TRUST_FOR: Duration = Duration::from_secs(5 * 60);
static LOGIN_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn session_file() -> std::path::PathBuf {
    user_data().join("session.bin")
}

fn ygg() -> String {
    format!("{}/api/yggdrasil", backend())
}

// ── Encryption (Windows DPAPI: only this Windows user can read the file) ─────

#[cfg(windows)]
mod protect {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    fn run(data: &[u8], encrypt: bool) -> Option<Vec<u8>> {
        // SAFETY: standard DPAPI calls; the output buffer is freed with LocalFree
        unsafe {
            let input = CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 };
            let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
            let ok = if encrypt {
                CryptProtectData(
                    &input,
                    std::ptr::null(),
                    std::ptr::null(),
                    std::ptr::null(),
                    std::ptr::null(),
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut out,
                )
            } else {
                CryptUnprotectData(
                    &input,
                    std::ptr::null_mut(),
                    std::ptr::null(),
                    std::ptr::null(),
                    std::ptr::null(),
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut out,
                )
            };
            if ok == 0 || out.pbData.is_null() {
                return None;
            }
            let v = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
            LocalFree(out.pbData as _);
            Some(v)
        }
    }
    pub fn encrypt(data: &[u8]) -> Option<Vec<u8>> {
        run(data, true)
    }
    pub fn decrypt(data: &[u8]) -> Option<Vec<u8>> {
        run(data, false)
    }
}

#[cfg(not(windows))]
mod protect {
    pub fn encrypt(data: &[u8]) -> Option<Vec<u8>> {
        Some(data.to_vec())
    }
    pub fn decrypt(data: &[u8]) -> Option<Vec<u8>> {
        Some(data.to_vec())
    }
}

// ── Saving ───────────────────────────────────────────────────────────────────

fn mark_confirmed(yes: bool) {
    *CONFIRMED_AT.lock().unwrap() = if yes { Some(Instant::now()) } else { None };
}

/// The next request must ask the server about the session again (e.g. the backend answered 401)
pub fn forget_confirmation() {
    mark_confirmed(false);
}

async fn save(s: Option<Session>) -> LResult<()> {
    *CURRENT.lock().unwrap() = s.clone();
    mark_confirmed(s.is_some());
    let Some(s) = s else {
        let _ = tokio::fs::remove_file(session_file()).await;
        return Ok(());
    };
    let json = serde_json::to_vec(&s)?;
    let data = protect::encrypt(&json).ok_or_else(|| LErr::new(Code::Unknown, "encryption failed"))?;
    tokio::fs::create_dir_all(user_data()).await?;
    tokio::fs::write(session_file(), data).await?;
    Ok(())
}

async fn load() -> Option<Session> {
    let data = tokio::fs::read(session_file()).await.ok()?;
    let json = protect::decrypt(&data)?;
    serde_json::from_slice(&json).ok()
}

async fn post(url: &str, body: serde_json::Value) -> LResult<reqwest::Response> {
    HTTP.post(url)
        .json(&body)
        .send()
        .await
        .map_err(|e| LErr::new(Code::Offline, t("fe.offline")).with_cause(e))
}

// ── Check / refresh the token ───────────────────────────────────────────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Refreshed {
    access_token: String,
    client_token: String,
    selected_profile: Profile,
}

/// Returns a valid session or None (need to log in again). Refreshes an expired token.
/// If the backend is unreachable — returns an error (so the player isn't logged out over a network glitch).
/// A session the server confirmed in the last few minutes is returned without asking again.
pub async fn get_session() -> LResult<Option<Session>> {
    session(false).await
}

/// Same, but always asks the server right now (before launching the game)
pub async fn get_fresh_session() -> LResult<Option<Session>> {
    session(true).await
}

async fn session(fresh: bool) -> LResult<Option<Session>> {
    let cur = CURRENT.lock().unwrap().clone();
    if let (false, Some(s)) = (fresh, &cur) {
        let trusted = CONFIRMED_AT.lock().unwrap().map_or(false, |at| at.elapsed() < TRUST_FOR);
        if trusted {
            return Ok(Some(s.clone()));
        }
    }
    let s = match cur {
        Some(s) => s,
        None => match load().await {
            Some(s) => s,
            None => return Ok(None),
        },
    };
    let v = post(
        &format!("{}/authserver/validate", ygg()),
        json!({ "accessToken": s.access_token, "clientToken": s.client_token }),
    )
    .await?;
    if v.status().as_u16() == 204 {
        *CURRENT.lock().unwrap() = Some(s.clone());
        mark_confirmed(true);
        return Ok(Some(s));
    }
    if v.status().as_u16() != 403 {
        return Err(LErr::new(Code::Unavailable, tv("auth.unavailable", &[("status", v.status().as_u16().to_string())])));
    }
    let r = post(
        &format!("{}/authserver/refresh", ygg()),
        json!({ "accessToken": s.access_token, "clientToken": s.client_token }),
    )
    .await?;
    if r.status().as_u16() == 403 {
        save(None).await?;
        return Ok(None);
    }
    if !r.status().is_success() {
        return Err(LErr::new(Code::Unavailable, tv("auth.unavailable", &[("status", r.status().as_u16().to_string())])));
    }
    let d: Refreshed = r.json().await?;
    let updated = Session { access_token: d.access_token, client_token: d.client_token, profile: d.selected_profile, user: s.user };
    save(Some(updated.clone())).await?;
    Ok(Some(updated))
}

// ── Login ────────────────────────────────────────────────────────────────────

fn done_page(ok: bool, text: &str) -> String {
    format!(
        "<!DOCTYPE html><html><head><meta charset=\"utf-8\">\
<title>Лаунчер</title><style>body{{font-family:system-ui,sans-serif;background:#12141a;color:#e8e8ee;\
display:grid;place-items:center;height:100vh;margin:0}}div{{text-align:center}}h1{{font-size:22px}}</style></head>\
<body><div><h1>{} {}</h1><p>{}</p></div></body></html>",
        if ok { "✅" } else { "❌" },
        text,
        t("auth.pageClose")
    )
}

fn random_b64(n: usize) -> String {
    let mut b = vec![0u8; n];
    rand::thread_rng().fill_bytes(&mut b);
    URL_SAFE_NO_PAD.encode(b)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TokenResponse {
    access_token: String,
    client_token: String,
    selected_profile: Profile,
    user: User,
}

async fn respond(stream: &mut tokio::net::TcpStream, status: &str, body: &str) {
    let resp = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(resp.as_bytes()).await;
    let _ = stream.shutdown().await;
}

/// Log in (if a login is already running — wait for it)
pub async fn login(open_url: impl Fn(String)) -> LResult<Session> {
    let _guard = LOGIN_LOCK.lock().await;
    // Someone else's login finished while we waited
    if let Some(s) = CURRENT.lock().unwrap().clone() {
        return Ok(s);
    }
    let state = random_b64(16);
    let verifier = random_b64(32);
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    let q = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("port", &port.to_string())
        .append_pair("state", &state)
        .append_pair("code_challenge", &challenge)
        .append_pair("code_challenge_method", "S256")
        .finish();
    open_url(format!("{}/launcher/login?{q}", backend()));

    // If the player didn't finish logging in within 5 minutes — cancel
    let work = async {
        let result: LResult<Session> = loop {
            let (mut stream, _) = match listener.accept().await {
                Ok(x) => x,
                Err(e) => break Err(LErr::from(e)),
            };
            let mut buf = vec![0u8; 8192];
            let n = tokio::time::timeout(Duration::from_secs(10), stream.read(&mut buf)).await.unwrap_or(Ok(0)).unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            let target = req.lines().next().and_then(|l| l.split_whitespace().nth(1)).unwrap_or("/").to_string();
            let url = url::Url::parse(&format!("http://127.0.0.1{target}"))
                .unwrap_or_else(|_| url::Url::parse("http://127.0.0.1/").unwrap());
            if url.path() != "/callback" {
                respond(&mut stream, "404 Not Found", "").await;
                continue;
            }
            let params: std::collections::HashMap<String, String> = url.query_pairs().into_owned().collect();
            let code = params.get("code").cloned().unwrap_or_default();
            if params.get("state") != Some(&state) || code.is_empty() {
                respond(&mut stream, "400 Bad Request", &done_page(false, &t("auth.pageFail"))).await;
                break Err(LErr::new(Code::Unknown, t("auth.badResponse")));
            }
            let result: LResult<Session> = async {
                let r = post(&format!("{}/launcher/token", backend()), json!({ "code": code, "code_verifier": verifier })).await?;
                if !r.status().is_success() {
                    return Err(LErr::new(Code::Auth, tv("auth.rejected", &[("status", r.status().as_u16().to_string())])));
                }
                let d: TokenResponse = r.json().await?;
                let s = Session { access_token: d.access_token, client_token: d.client_token, profile: d.selected_profile, user: d.user };
                save(Some(s.clone())).await?;
                Ok::<Session, LErr>(s)
            }
            .await;
            match &result {
                Ok(s) => respond(&mut stream, "200 OK", &done_page(true, &tv("auth.pageOk", &[("name", s.profile.name.clone())]))).await,
                Err(_) => respond(&mut stream, "400 Bad Request", &done_page(false, &t("auth.pageFail"))).await,
            }
            break result;
        };
        result
    };
    match tokio::time::timeout(Duration::from_secs(300), work).await {
        Ok(r) => r,
        Err(_) => Err(LErr::new(Code::Unknown, t("auth.timeout"))),
    }
}

pub async fn logout() {
    let s = match CURRENT.lock().unwrap().clone() {
        Some(s) => Some(s),
        None => None,
    };
    let s = match s {
        Some(s) => Some(s),
        None => load().await,
    };
    if let Some(s) = s {
        let _ = post(&format!("{}/authserver/invalidate", ygg()), json!({ "accessToken": s.access_token })).await;
    }
    let _ = save(None).await;
}
