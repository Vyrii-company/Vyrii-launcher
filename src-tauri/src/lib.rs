// Main part of the launcher: the window and the commands the interface calls.

mod auth;
mod authlib;
mod config;
mod discord;
mod errors;
mod gpu;
mod i18n;
mod java;
mod log;
mod minecraft;
mod net;
mod pack;
mod serverlist;
mod settings;
mod skins;
mod updater;
mod versions;
mod ziputil;

use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine;
use regex::Regex;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, RunEvent, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_opener::OpenerExt;

use crate::config::{backend, default_game_dir, paths, GAME_FOLDER_NAME};
use crate::discord::{Activity, DISCORD};
use crate::errors::{busy, describe, Code, LErr, LResult};
use crate::i18n::{t, tv};
use crate::minecraft::{GameServer, Report};
use crate::net::{ProgressInfo, HTTP};

static APP: OnceLock<AppHandle> = OnceLock::new();
/// The launcher is busy: installing, verifying files or the game is running
static PLAYING: AtomicBool = AtomicBool::new(false);
/// Number of the last game launch (the delayed hide of the window applies only to its own launch)
static LAUNCH_NO: AtomicU64 = AtomicU64::new(0);
/// Where the player is playing now (server and start time) — for the Discord status
static PLAYING_ON: Mutex<Option<(String, String, i64)>> = Mutex::new(None);
static LAST_CRASH: Mutex<Option<PathBuf>> = Mutex::new(None);
static LAUNCHER_STARTED_AT: LazyLock<i64> = LazyLock::new(now_ms);

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn app() -> &'static AppHandle {
    APP.get().expect("app handle")
}

/// The launcher window, if it still exists (it may have been closed during the game)
fn ui() -> Option<WebviewWindow> {
    app().get_webview_window("main")
}

fn send(channel: &str, data: Value) {
    let _ = app().emit(channel, data);
}

fn open_url(url: &str) {
    let _ = app().opener().open_url(url, None::<&str>);
}

fn open_path(p: &Path) {
    let _ = app().opener().open_path(p.display().to_string(), None::<&str>);
}

/// Error for a command: the message for the player (details go to the log)
fn fail(e: LErr) -> String {
    log::error(e.full());
    e.message
}

// ── Requests to the backend ────────────────────────────────────────────────

/// Request to the backend on behalf of the player (with the game token).
/// The session is trusted for a few minutes; if the backend says it has expired — confirm it and try once more.
async fn authed_fetch(path: &str, method: reqwest::Method, body: Option<(Vec<u8>, &str)>) -> LResult<Value> {
    for attempt in 0..2 {
        let session = if attempt == 0 { auth::get_session().await? } else { auth::get_fresh_session().await? };
        let session = session.ok_or_else(|| LErr::new(Code::Auth, t("session.expired")))?;
        let mut req = HTTP.request(method.clone(), format!("{}{}", backend(), path)).bearer_auth(&session.access_token);
        if let Some((bytes, ct)) = &body {
            req = req.header("Content-Type", *ct).body(bytes.clone());
        }
        let res = req.send().await.map_err(|e| LErr::new(Code::Offline, t("fe.offline")).with_cause(e))?;
        let status = res.status().as_u16();
        if status == 401 && attempt == 0 {
            auth::forget_confirmation();
            continue;
        }
        let data: Value = res.json().await.unwrap_or(json!({}));
        if status == 401 {
            return Err(LErr::new(Code::Auth, t("session.expired")));
        }
        if !(200..300).contains(&status) {
            let msg = data["error"]
                .as_str()
                .or(data["message"].as_str())
                .map(String::from)
                .unwrap_or_else(|| tv("err.status", &[("status", status.to_string())]));
            return Err(LErr::new(if status >= 500 { Code::Unavailable } else { Code::Unknown }, msg));
        }
        return Ok(data);
    }
    Err(LErr::new(Code::Auth, t("session.expired")))
}

/// The last server list from the backend (the server settings window uses it without another request)
static LAST_SERVERS: Mutex<Vec<Value>> = Mutex::new(Vec::new());

async fn fetch_servers() -> LResult<Vec<Value>> {
    let v = authed_fetch("/api/servers", reqwest::Method::GET, None).await?;
    let list = v.as_array().cloned().unwrap_or_default();
    *LAST_SERVERS.lock().unwrap() = list.clone();
    Ok(list)
}

/// Backend settings: Discord application ID for the status and the site address
static LAUNCHER_CONFIG: Mutex<Option<Value>> = Mutex::new(None);
async fn launcher_config() -> LResult<Value> {
    if let Some(c) = LAUNCHER_CONFIG.lock().unwrap().clone() {
        return Ok(c);
    }
    let c = authed_fetch("/api/launcher/config", reqwest::Method::GET, None).await?;
    *LAUNCHER_CONFIG.lock().unwrap() = Some(c.clone());
    Ok(c)
}

/// Skin file as data:URL (the interface doesn't go online itself). Cached — skins at an address don't change.
static SKIN_CACHE: LazyLock<Mutex<HashMap<String, String>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
async fn skin_data(url: &str) -> Option<String> {
    if let Some(d) = SKIN_CACHE.lock().unwrap().get(url) {
        return Some(d.clone());
    }
    let res = HTTP.get(url).send().await.ok()?;
    if !res.status().is_success() {
        return None;
    }
    let bytes = res.bytes().await.ok()?;
    let d = format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(&bytes));
    SKIN_CACHE.lock().unwrap().insert(url.to_string(), d.clone());
    Some(d)
}

/// Add the skin file itself (data:URL) to the profile, so the interface can draw it
async fn with_skin(mut p: Value) -> Value {
    if let Some(url) = p["skin"]["url"].as_str().map(String::from) {
        if let Some(d) = skin_data(&url).await {
            p["skin"]["dataUrl"] = json!(d);
        }
    }
    p
}

/// How many faces of online players the interface shows next to the "Play" button
const FACES_SHOWN: usize = 5;

/// Servers for the interface: with faces of online players (only the shown ones, loaded all at once)
async fn servers_for_ui() -> LResult<Vec<Value>> {
    let mut list = fetch_servers().await?;
    let prefix = format!("{}/", backend());
    let mut jobs = tokio::task::JoinSet::new();
    for (si, s) in list.iter().enumerate() {
        let Some(players) = s["status"]["players"].as_array() else { continue };
        for (pi, p) in players.iter().take(FACES_SHOWN).enumerate() {
            if let Some(url) = p["skin"]["url"].as_str().filter(|u| u.starts_with(&prefix)).map(String::from) {
                jobs.spawn(async move { (si, pi, skin_data(&url).await) });
            }
        }
    }
    while let Some(done) = jobs.join_next().await {
        if let Ok((si, pi, Some(d))) = done {
            list[si]["status"]["players"][pi]["skin"]["dataUrl"] = json!(d);
        }
    }
    Ok(list)
}

// ── Commands: profile and login ────────────────────────────────────────────

#[tauri::command]
async fn profile_get() -> Result<Value, String> {
    let p = authed_fetch("/api/profile", reqwest::Method::GET, None).await.map_err(fail)?;
    Ok(with_skin(p).await)
}

#[tauri::command]
async fn profile_upload_skin(bytes: Vec<u8>, model: String) -> Result<Value, String> {
    if bytes.len() > 64 * 1024 {
        return Err(t("err.tooBig"));
    }
    let m = if model == "slim" { "slim" } else { "classic" };
    let p = authed_fetch(&format!("/api/profile/skin?model={m}"), reqwest::Method::POST, Some((bytes, "image/png")))
        .await
        .map_err(fail)?;
    Ok(with_skin(p).await)
}

#[tauri::command]
async fn profile_reset_skin() -> Result<Value, String> {
    let p = authed_fetch("/api/profile/skin", reqwest::Method::DELETE, None).await.map_err(fail)?;
    Ok(with_skin(p).await)
}

#[tauri::command]
async fn session_get() -> Result<Value, String> {
    let s = auth::get_session().await.map_err(fail)?;
    Ok(match s {
        Some(s) => json!({ "profile": s.profile, "user": s.user }),
        None => Value::Null,
    })
}

#[tauri::command]
async fn session_login() -> Result<Value, String> {
    let s = auth::login(|url| open_url(&url)).await.map_err(fail)?;
    tauri::async_runtime::spawn(refresh_presence());
    if let Some(w) = ui() {
        let _ = w.show();
        let _ = w.set_focus();
    }
    Ok(json!({ "profile": s.profile, "user": s.user }))
}

#[tauri::command]
async fn session_logout() {
    auth::logout().await;
    *LAUNCHER_CONFIG.lock().unwrap() = None;
    DISCORD.clear().await;
}

#[tauri::command]
async fn servers_list() -> Result<Vec<Value>, String> {
    servers_for_ui().await.map_err(fail)
}

fn valid_id(id: &str) -> bool {
    settings::valid_id(id)
}

/// Open a log: the launcher's, the game's (last launch) or a crash report
#[tauri::command]
fn logs_open(kind: String, server_id: Option<String>) -> String {
    if kind == "launcher" {
        let p = log::launcher_log_path();
        if !p.exists() {
            log::info("Журнал створено");
        }
        open_path(&p);
        return String::new();
    }
    if kind == "crash" {
        if let Some(p) = LAST_CRASH.lock().unwrap().clone() {
            if p.exists() {
                open_path(&p);
            }
        }
        return String::new();
    }
    if let (true, Some(id)) = (kind == "game", server_id) {
        if valid_id(&id) {
            let f = paths().instance(&id).join("launcher-log.txt");
            if f.exists() {
                open_path(&f);
            }
        }
    }
    String::new()
}

// ── Translations and settings ──────────────────────────────────────────────

#[tauri::command]
fn update_get() -> updater::UpdateState {
    updater::status()
}

#[tauri::command]
fn skin_defaults() -> skins::DefaultSkins {
    skins::get_default()
}

/// The newest news item for the line under the server (title + link to the article on the site).
/// No news or no connection — null, the line is simply not shown.
#[tauri::command]
async fn news_latest() -> Value {
    let lang = settings::get().language;
    let url = format!("{}/api/news?lang={lang}", backend());
    let Ok(list) = net::get_json::<Value>(&url).await else { return Value::Null };
    let Some(first) = list.as_array().and_then(|a| a.first()) else { return Value::Null };
    let title = first["title"].as_str().unwrap_or("").trim();
    let link = first["url"].as_str().unwrap_or("");
    // Only links to the site over https — nothing else is opened from here
    if title.is_empty() || !link.starts_with("https://") {
        return Value::Null;
    }
    json!({ "title": title.chars().take(120).collect::<String>(), "url": link })
}

#[tauri::command]
fn i18n_get() -> Value {
    json!({ "lang": settings::get().language, "dict": i18n::dictionary() })
}

/// Settings together with reference data for the interface
fn settings_for_ui() -> Value {
    let mut v = serde_json::to_value(settings::get()).unwrap_or(json!({}));
    v["totalMemoryMb"] = json!(settings::total_memory_mb());
    v["gameDirPath"] = json!(paths().root.display().to_string());
    v["platform"] = json!(if cfg!(windows) { "win32" } else if cfg!(target_os = "macos") { "darwin" } else { "linux" });
    v["languages"] = i18n::language_names();
    v["appVersion"] = json!(config::LAUNCHER_VERSION);
    v
}

#[tauri::command]
fn settings_get() -> Value {
    settings_for_ui()
}

#[tauri::command]
fn settings_set(patch: Value) -> Value {
    // The game folder changes only via settings_change_game_dir, servers — via server_set_settings
    let mut patch = patch;
    if let Some(o) = patch.as_object_mut() {
        o.remove("gameDir");
        o.remove("servers");
    }
    settings::set(&patch);
    if let Some(w) = ui() {
        let _ = w.set_title(&t("brand"));
    }
    settings_for_ui()
}

#[tauri::command]
fn settings_open_game_dir() {
    let root = paths().root;
    let _ = std::fs::create_dir_all(&root);
    open_path(&root);
}

fn has_files(dir: &Path) -> bool {
    std::fs::read_dir(dir).map(|mut r| r.next().is_some()).unwrap_or(false)
}

fn copy_dir(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for e in std::fs::read_dir(from)? {
        let e = e?;
        let target = to.join(e.file_name());
        if e.file_type()?.is_dir() {
            copy_dir(&e.path(), &target)?;
        } else {
            std::fs::copy(e.path(), target)?;
        }
    }
    Ok(())
}

fn norm_path(p: &Path) -> String {
    let s = p.display().to_string();
    let s = s.trim_end_matches(['\\', '/']).to_string();
    if cfg!(windows) { s.to_lowercase() } else { s }
}

/// Dialog with buttons; returns the index of the pressed button (None — closed)
fn ask(level: rfd::MessageLevel, title: &str, text: &str, buttons: &[String]) -> Option<usize> {
    let mut d = rfd::MessageDialog::new().set_level(level).set_title(title).set_description(text);
    d = match buttons.len() {
        2 => d.set_buttons(rfd::MessageButtons::OkCancelCustom(buttons[0].clone(), buttons[1].clone())),
        _ => d.set_buttons(rfd::MessageButtons::YesNoCancelCustom(
            buttons[0].clone(),
            buttons[1].clone(),
            buttons[2].clone(),
        )),
    };
    match d.show() {
        rfd::MessageDialogResult::Custom(label) => buttons.iter().position(|b| *b == label),
        rfd::MessageDialogResult::Ok | rfd::MessageDialogResult::Yes => Some(0),
        rfd::MessageDialogResult::No => Some(1),
        rfd::MessageDialogResult::Cancel => Some(buttons.len() - 1),
    }
}

/// Change the game folder: "choose" — pick a new one, "default" — back to the standard one
#[tauri::command]
async fn settings_change_game_dir(mode: String) -> Result<Value, String> {
    if PLAYING.load(Ordering::SeqCst) {
        return Err(t("dir.busy"));
    }
    let old_root = paths().root;
    let new_root = if mode == "default" {
        default_game_dir()
    } else {
        let title = t("dir.chooseTitle");
        let picked = tokio::task::spawn_blocking(move || rfd::FileDialog::new().set_title(&title).pick_folder())
            .await
            .ok()
            .flatten();
        let Some(chosen) = picked else { return Ok(settings_for_ui()) };
        // Create our own sub-folder so game files aren't mixed with others
        if chosen.file_name().map(|n| n == GAME_FOLDER_NAME).unwrap_or(false) {
            chosen
        } else {
            chosen.join(GAME_FOLDER_NAME)
        }
    };
    let (n, o) = (norm_path(&new_root), norm_path(&old_root));
    if n == o {
        return Ok(settings_for_ui());
    }
    let sep = if cfg!(windows) { "\\" } else { "/" };
    if n.starts_with(&format!("{o}{sep}")) {
        return Err(t("dir.inside"));
    }
    // The game can't go into the launcher's own folder — it would be wiped on update
    if let Some(app_dir) = std::env::current_exe().ok().and_then(|p| p.parent().map(|d| d.to_path_buf())) {
        if !cfg!(debug_assertions) && format!("{n}{sep}").starts_with(&format!("{}{sep}", norm_path(&app_dir))) {
            return Err(t("dir.insideApp"));
        }
    }

    if has_files(&old_root) {
        let buttons = vec![t("dir.move"), t("dir.fresh"), t("dir.cancel")];
        let title = t("dir.moveTitle");
        let text = format!(
            "{}\n\n{}",
            tv("dir.moveMessage", &[("path", new_root.display().to_string())]),
            t("dir.moveDetail")
        );
        let choice = tokio::task::spawn_blocking(move || ask(rfd::MessageLevel::Info, &title, &text, &buttons))
            .await
            .ok()
            .flatten();
        match choice {
            Some(0) => {
                send("settings:moving", json!(true));
                let (from, to) = (old_root.clone(), new_root.clone());
                let r = tokio::task::spawn_blocking(move || -> std::io::Result<()> {
                    if let Some(parent) = to.parent() {
                        std::fs::create_dir_all(parent)?;
                    }
                    // Same disk — instant; another disk — copy
                    if std::fs::rename(&from, &to).is_err() {
                        copy_dir(&from, &to)?;
                        std::fs::remove_dir_all(&from)?;
                    }
                    Ok(())
                })
                .await;
                send("settings:moving", json!(false));
                match r {
                    Ok(Ok(())) => {}
                    Ok(Err(e)) => return Err(tv("dir.moveFailed", &[("error", e.to_string())])),
                    Err(e) => return Err(tv("dir.moveFailed", &[("error", e.to_string())])),
                }
            }
            Some(1) => {}
            _ => return Ok(settings_for_ui()),
        }
    }
    let value = if norm_path(&new_root) == norm_path(&default_game_dir()) { String::new() } else { new_root.display().to_string() };
    settings::set(&json!({ "gameDir": value }));
    Ok(settings_for_ui())
}

// ── Settings of a single server ────────────────────────────────────────────

fn folder_size(dir: &Path) -> u64 {
    let Ok(rd) = std::fs::read_dir(dir) else { return 0 };
    rd.flatten()
        .map(|e| match e.file_type() {
            Ok(t) if t.is_dir() => folder_size(&e.path()),
            Ok(t) if t.is_file() => e.metadata().map(|m| m.len()).unwrap_or(0),
            _ => 0,
        })
        .sum()
}

/// Recommended memory for the server: from the last server list (if it isn't there — ask the backend)
async fn recommended_mb(id: &str) -> u64 {
    let pick = |list: &[Value]| list.iter().find(|s| s["id"] == id).map(|s| s["memoryMb"].as_u64().unwrap_or(4096));
    let cached = pick(LAST_SERVERS.lock().unwrap().as_slice());
    let found = match cached {
        Some(v) => Some(v),
        None => {
            let fresh = fetch_servers().await.unwrap_or_default();
            pick(fresh.as_slice())
        }
    };
    found.unwrap_or(4096)
}

async fn server_settings_for_ui(id: &str) -> Value {
    let recommended = recommended_mb(id).await;
    let dir = paths().instance(id);
    let d2 = dir.clone();
    let size = tokio::task::spawn_blocking(move || folder_size(&d2)).await.unwrap_or(0);
    json!({
        "memoryMb": settings::server(id).memory_mb,
        "recommendedMb": recommended,
        "totalMemoryMb": settings::total_memory_mb(),
        "instancePath": dir.display().to_string(),
        "exists": dir.exists(),
        "sizeBytes": size,
    })
}

#[tauri::command]
async fn server_get_settings(server_id: String) -> Result<Value, String> {
    if !valid_id(&server_id) {
        return Err(t("game.serverNotFound"));
    }
    Ok(server_settings_for_ui(&server_id).await)
}

#[tauri::command]
async fn server_set_settings(server_id: String, patch: Value) -> Result<Value, String> {
    if !valid_id(&server_id) {
        return Err(t("game.serverNotFound"));
    }
    let mem = patch["memoryMb"].as_f64().unwrap_or(0.0).max(0.0) as u64;
    settings::set_server(&server_id, mem);
    // Only the memory changed — no need to recount the folder size or ask the backend again
    Ok(json!({ "memoryMb": settings::server(&server_id).memory_mb }))
}

#[tauri::command]
fn game_open_folder(server_id: String) {
    if !valid_id(&server_id) {
        return;
    }
    let dir = paths().instance(&server_id);
    let _ = std::fs::create_dir_all(&dir);
    open_path(&dir);
}

/// Delete this server's game files — to the recycle bin, so they can be restored
#[tauri::command]
async fn server_delete_files(server_id: String, name: String) -> Result<Value, String> {
    if !valid_id(&server_id) {
        return Err(t("game.serverNotFound"));
    }
    if PLAYING.load(Ordering::SeqCst) {
        return Err(t("srv.busy"));
    }
    let dir = paths().instance(&server_id);
    if !dir.exists() {
        return Ok(server_settings_for_ui(&server_id).await);
    }
    let shown = if name.is_empty() { server_id.clone() } else { name };
    let buttons = vec![t("srv.deleteConfirm"), t("dir.cancel")];
    let title = t("srv.deleteTitle");
    let text = format!("{}\n\n{}", tv("srv.deleteMessage", &[("name", shown)]), t("srv.deleteDetail"));
    let choice = tokio::task::spawn_blocking(move || ask(rfd::MessageLevel::Warning, &title, &text, &buttons))
        .await
        .ok()
        .flatten();
    if choice != Some(0) {
        return Ok(server_settings_for_ui(&server_id).await);
    }
    let d2 = dir.clone();
    let r = tokio::task::spawn_blocking(move || trash::delete(&d2)).await;
    match r {
        Ok(Ok(())) => {}
        Ok(Err(e)) => return Err(tv("srv.deleteFailed", &[("error", e.to_string())])),
        Err(e) => return Err(tv("srv.deleteFailed", &[("error", e.to_string())])),
    }
    Ok(server_settings_for_ui(&server_id).await)
}

#[tauri::command]
fn open_external(url: String) {
    if url.starts_with("https://") {
        open_url(&url);
    }
}

// ── Game ───────────────────────────────────────────────────────────────────

struct Prepared {
    session: auth::Session,
    server: GameServer,
    memory_mb: u64,
    inst: minecraft::Installed,
    fixed: u64,
}

/// Prepare the game: Minecraft, Java, mod pack. verify — full check of all files.
async fn prepare(server_id: &str, verify: bool) -> LResult<Prepared> {
    // The game gets the token — make sure the server accepts it right now
    let session = auth::get_fresh_session().await?.ok_or_else(|| LErr::new(Code::Auth, t("session.expired")))?;
    let raw = fetch_servers()
        .await?
        .into_iter()
        .find(|s| s["id"] == server_id)
        .ok_or_else(|| LErr::new(Code::Unknown, t("game.serverNotFound")))?;
    if raw["maintenance"].is_object() && raw["maintenance"]["canJoin"] != json!(true) {
        let msg = raw["maintenance"]["message"].as_str().filter(|m| !m.is_empty()).unwrap_or("maintenance");
        return Err(LErr::new(Code::Maintenance, msg));
    }
    let server: GameServer = serde_json::from_value(raw.clone())?;
    let memory_mb = raw["memoryMb"].as_u64().unwrap_or(0);

    let report: Report = Arc::new(|stage: String, p: Option<ProgressInfo>| {
        let mut v = match p {
            Some(p) => serde_json::to_value(p).unwrap_or(json!({})),
            None => json!({}),
        };
        v["stage"] = json!(stage);
        send("game:progress", v);
    });
    let (inst, downloaded) = minecraft::install(&server, report.clone(), verify, Some(&session.access_token)).await?;
    // Check and sync the server's mod pack
    let pack = pack::sync_pack(&server.id, &session, report, verify).await?;
    Ok(Prepared { session, server, memory_mb, inst, fixed: downloaded + pack.downloaded + pack.removed })
}

static OOM_MUCH: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)Could not reserve enough space|Invalid maximum heap size|Initial heap size set to a larger value").unwrap()
});
static OOM: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)OutOfMemoryError").unwrap());
static MODS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)Incompatible mods? found|Mod resolution failed|requires .{0,80} which is missing|MixinApplyError|Mixin apply.{0,40}failed|FormattedException|ModResolutionException").unwrap()
});

/// What went wrong in the game: look at the end of the game log
fn crash_hint(log_file: &Path) -> &'static str {
    let tail = (|| -> std::io::Result<String> {
        let mut f = std::fs::File::open(log_file)?;
        let size = f.metadata()?.len();
        let len = size.min(256 * 1024);
        f.seek(SeekFrom::Start(size - len))?;
        let mut buf = Vec::new();
        f.take(len).read_to_end(&mut buf)?;
        Ok(String::from_utf8_lossy(&buf).to_string())
    })();
    let Ok(tail) = tail else { return "generic" };
    if OOM_MUCH.is_match(&tail) {
        "memTooMuch"
    } else if OOM.is_match(&tail) {
        "oom"
    } else if MODS.is_match(&tail) {
        "mods"
    } else {
        "generic"
    }
}

/// The newest crash report created after the game started
fn newest_crash_report(game_dir: &Path, since: SystemTime) -> Option<PathBuf> {
    let mut best: Option<(PathBuf, SystemTime)> = None;
    for e in std::fs::read_dir(game_dir.join("crash-reports")).ok()?.flatten() {
        let Ok(at) = e.metadata().and_then(|m| m.modified()) else { continue };
        if at >= since && best.as_ref().map_or(true, |(_, b)| at > *b) {
            best = Some((e.path(), at));
        }
    }
    best.map(|(p, _)| p)
}

// ── Discord status ─────────────────────────────────────────────────────────
// While the launcher is open (and in the background during the game) Discord shows "Playing Vyrii".
// In the launcher: "In the launcher", in the game: the server name and version.

static DISCORD_STATE: Mutex<&str> = Mutex::new("unknown");

async fn refresh_presence() {
    let result: LResult<bool> = async {
        if auth::get_session().await?.is_none() {
            *PLAYING_ON.lock().unwrap() = None;
            return Ok(false);
        }
        let cfg = launcher_config().await?;
        let site = cfg["site"].as_str().unwrap_or("").to_string();
        let mut act = Activity {
            large_image_key: Some("vyrii".into()),
            large_image_text: Some(t("brand")),
            ..Default::default()
        };
        if site.starts_with("https://") {
            act.buttons.push((t("rpc.button"), site));
        }
        let playing = PLAYING_ON.lock().unwrap().clone();
        match playing {
            Some((name, mc, started)) => {
                act.details = Some(tv("rpc.details", &[("server", name)]));
                act.state = Some(tv("rpc.state", &[("version", mc)]));
                act.start_timestamp = Some(started);
            }
            None => {
                act.details = Some(t("rpc.inLauncher"));
                act.state = Some(t("rpc.choosing"));
                act.start_timestamp = Some(*LAUNCHER_STARTED_AT);
            }
        }
        let id = cfg["discordClientId"].as_str().unwrap_or("").to_string();
        Ok::<bool, LErr>(DISCORD.set(&id, &act).await)
    }
    .await;
    let now = match &result {
        Ok(true) => "on",
        _ => "off",
    };
    let mut state = DISCORD_STATE.lock().unwrap();
    if *state != now {
        match &result {
            Ok(true) => log::info("Discord: статус показано"),
            Ok(false) => log::info("Discord не знайдено (не запущений?)"),
            Err(e) => log::warn(format!("Discord-статус не показано: {}", e.full())),
        }
    }
    *state = now;
}

fn progress_launching() {
    send("game:progress", json!({ "stage": t("stage.launching") }));
}

fn busy_result(message: String) -> Value {
    json!({ "ok": false, "error": busy(message) })
}

#[tauri::command]
async fn game_play(server_id: String) -> Value {
    if PLAYING.load(Ordering::SeqCst) {
        return busy_result(t("game.alreadyRunning"));
    }
    if updater::is_updating() {
        return busy_result(t("update.busy"));
    }
    if !valid_id(&server_id) {
        return json!({ "ok": false, "error": describe(&LErr::new(Code::Unknown, t("game.serverNotFound"))) });
    }
    // Take the flag in one step, so two quick presses can't both pass
    if PLAYING.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst).is_err() {
        return busy_result(t("game.alreadyRunning"));
    }
    match play(&server_id).await {
        Ok(()) => json!({ "ok": true }),
        Err(e) => {
            PLAYING.store(false, Ordering::SeqCst);
            log::error(format!("Не вдалося запустити гру ({server_id}): {}", e.full()));
            json!({ "ok": false, "error": describe(&e) })
        }
    }
}

async fn play(server_id: &str) -> LResult<()> {
    log::info(format!("Запуск гри: сервер {server_id}"));
    let Prepared { session, server, memory_mb, inst, .. } = prepare(server_id, false).await?;
    let s = settings::get();
    let env = gpu::apply(&inst.java_path, &s.gpu);

    // The server goes into "Multiplayer" right away (first); an error here doesn't stop the launch
    if let Some(addr) = &server.address {
        if let Err(e) = serverlist::ensure_server_listed(&paths().instance(&server.id), &server.name, addr) {
            log::warn(format!("Не вдалося додати сервер у список гри: {}", e.message));
        }
    }

    progress_launching();
    let own = settings::server(&server.id).memory_mb;
    let opts = minecraft::LaunchOptions {
        memory_mb: if own > 0 { own } else if memory_mb > 0 { memory_mb } else { 4096 },
        window: s.window.map(|w| (w.width, w.height)),
        fullscreen: s.fullscreen,
        game_lang: i18n::minecraft_lang(&s.language).to_string(),
        env,
    };
    let mut child = minecraft::launch(&server, &session, &inst, &opts)?;

    let started = SystemTime::now();
    send("game:started", json!({ "serverId": server.id }));
    // The launcher shows the "portal" for a moment and then hides — only if this same game is still running
    let launch = LAUNCH_NO.fetch_add(1, Ordering::SeqCst) + 1;
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(2200)).await;
        if PLAYING.load(Ordering::SeqCst) && LAUNCH_NO.load(Ordering::SeqCst) == launch {
            if let Some(w) = ui() {
                let _ = w.hide();
            }
        }
    });
    *PLAYING_ON.lock().unwrap() = Some((server.name.clone(), server.minecraft.clone(), now_ms()));
    tauri::async_runtime::spawn(refresh_presence());

    // Wait for the game to finish in a separate thread
    let server_id = server.id.clone();
    std::thread::spawn(move || {
        let status = child.wait();
        let code = status.as_ref().ok().and_then(|s| s.code());
        let game_dir = paths().instance(&server_id);
        let log_file = game_dir.join("launcher-log.txt");
        if let Ok(mut f) = std::fs::OpenOptions::new().append(true).open(&log_file) {
            let shown = code.map(|c| c.to_string()).unwrap_or_else(|| "null".into());
            let _ = writeln!(f, "\n[Гра завершилася з кодом {shown}]");
        }
        PLAYING.store(false, Ordering::SeqCst);
        *PLAYING_ON.lock().unwrap() = None;

        // The player closed the launcher window during the game — after the game the launcher just quits
        let Some(w) = ui() else {
            log::info(format!("Гру закрито (код {code:?}), вікно лаунчера було закрите — виходжу"));
            tauri::async_runtime::block_on(DISCORD.close());
            app().exit(0);
            return;
        };
        tauri::async_runtime::spawn(refresh_presence());
        let _ = w.show();
        // Crash: not 0 (closed normally) and not a forced kill (no code)
        match code {
            Some(c) if c != 0 => {
                let report = newest_crash_report(&game_dir, started - Duration::from_secs(1));
                *LAST_CRASH.lock().unwrap() = report.clone();
                let hint = crash_hint(&log_file);
                log::error(format!("Гра на сервері {server_id} завершилася з кодом {c} ({hint})"));
                send(
                    "game:exited",
                    json!({ "code": c, "serverId": server_id, "crash": { "hint": hint, "hasReport": report.is_some() } }),
                );
            }
            _ => {
                log::info(format!("Гру закрито (код {code:?})"));
                send("game:exited", json!({ "code": 0, "serverId": server_id, "crash": null }));
            }
        }
    });
    Ok(())
}

/// "Verify files": check all game and pack files and re-download damaged ones
#[tauri::command]
async fn game_verify(server_id: String) -> Value {
    if PLAYING.load(Ordering::SeqCst) {
        return busy_result(t("srv.busy"));
    }
    if updater::is_updating() {
        return busy_result(t("update.busy"));
    }
    if !valid_id(&server_id) {
        return json!({ "ok": false, "error": describe(&LErr::new(Code::Unknown, t("game.serverNotFound"))) });
    }
    if PLAYING.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst).is_err() {
        return busy_result(t("srv.busy"));
    }
    log::info(format!("Перевірка файлів: сервер {server_id}"));
    let r = prepare(&server_id, true).await;
    PLAYING.store(false, Ordering::SeqCst);
    match r {
        Ok(p) => {
            log::info(format!("Перевірка файлів завершена: виправлено {}", p.fixed));
            json!({ "ok": true, "fixed": p.fixed })
        }
        Err(e) => {
            log::error(format!("Перевірка файлів не вдалася ({server_id}): {}", e.full()));
            json!({ "ok": false, "error": describe(&e) })
        }
    }
}

// ── Own window frame (the window has no Windows title bar) ─────────────────

#[tauri::command]
fn window_minimize(window: WebviewWindow) {
    let _ = window.minimize();
}

#[tauri::command]
fn window_close(window: WebviewWindow) {
    let _ = window.close();
}

/// Move the window: called when the mouse is pressed on the top bar or the left panel
#[tauri::command]
fn window_drag(window: WebviewWindow) {
    let _ = window.start_dragging();
}

// ── Window and start ───────────────────────────────────────────────────────

/// Launcher window size (the player can't resize it)
const WINDOW_W: f64 = 1250.0;
const WINDOW_H: f64 = 800.0;

/// On a small screen (e.g. a 1366×768 laptop) the window wouldn't fit — make it smaller, keeping the proportions
fn fit_to_screen(w: &WebviewWindow) {
    let Ok(Some(m)) = w.current_monitor() else { return };
    let screen: tauri::LogicalSize<f64> = m.size().to_logical(m.scale_factor());
    // Leave room for the taskbar and a small margin
    let k = ((screen.width - 40.0) / WINDOW_W).min((screen.height - 90.0) / WINDOW_H);
    if k < 1.0 && k > 0.3 {
        let _ = w.set_size(tauri::LogicalSize::new((WINDOW_W * k).round(), (WINDOW_H * k).round()));
        let _ = w.center();
    }
}

fn create_window(app: &AppHandle) {
    let built = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title(t("brand"))
        .inner_size(WINDOW_W, WINDOW_H)
        // Fixed size: no resizing, no maximize; own title bar instead of the Windows one
        .resizable(false)
        .maximizable(false)
        .decorations(false)
        // Shown after the size is checked against the screen
        .visible(false)
        // The launcher window never goes to other pages (so a foreign site doesn't get access to the launcher)
        .on_navigation(|url| {
            let host = url.host_str().unwrap_or("");
            // Only the launcher's own pages (localhost — only while developing)
            let own = url.scheme() == "tauri"
                || host == "tauri.localhost"
                || (cfg!(debug_assertions) && (host == "localhost" || host == "127.0.0.1"));
            if own {
                return true;
            }
            if url.scheme() == "https" {
                open_url(url.as_str());
            }
            false
        })
        .build();
    match built {
        Ok(w) => {
            fit_to_screen(&w);
            let _ = w.show();
        }
        Err(e) => log::error(format!("Не вдалося створити вікно: {e}")),
    }
}

pub fn run() {
    config::migrate_old_folders();
    LazyLock::force(&LAUNCHER_STARTED_AT);

    let app = tauri::Builder::default()
        // Only one copy of the launcher: opened again — show the window (or create it if it was closed during the game)
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if app.get_webview_window("main").is_none() {
                create_window(app);
            }
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            session_get,
            session_login,
            session_logout,
            servers_list,
            profile_get,
            skin_defaults,
            profile_upload_skin,
            profile_reset_skin,
            i18n_get,
            news_latest,
            update_get,
            settings_get,
            settings_set,
            settings_open_game_dir,
            settings_change_game_dir,
            game_play,
            game_verify,
            logs_open,
            game_open_folder,
            server_get_settings,
            server_set_settings,
            server_delete_files,
            open_external,
            window_minimize,
            window_close,
            window_drag,
        ])
        .setup(|a| {
            let _ = APP.set(a.handle().clone());
            create_window(a.handle());

            // Launcher updates (only in the installed launcher)
            if !cfg!(debug_assertions) {
                tauri::async_runtime::spawn(updater::run(
                    |s| send("update:status", serde_json::to_value(s).unwrap_or(Value::Null)),
                    || PLAYING.load(Ordering::SeqCst),
                    || app().exit(0),
                ));
            }
            // Discord status; if Discord isn't running yet or restarted — try again every 20 s
            tauri::async_runtime::spawn(async {
                refresh_presence().await;
                loop {
                    tokio::time::sleep(Duration::from_secs(20)).await;
                    if !DISCORD.connected() {
                        refresh_presence().await;
                    }
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building the launcher");

    app.run(|_app, event| {
        if let RunEvent::ExitRequested { api, code, .. } = event {
            // The window was closed during the game: keep running in the background until the game ends
            if code.is_none() && PLAYING.load(Ordering::SeqCst) {
                api.prevent_exit();
            }
        }
    });
}
