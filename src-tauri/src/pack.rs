// Checking and syncing the server's mod pack before every game launch.
//
// 1. Get the list of pack files from the backend (path, SHA-1, size, where to download).
// 2. Check each file in the game folder: missing or checksum differs → download again.
//    Checksums are remembered (by size and modification time) so we don't recompute them every time.
// 3. In "strict" folders (mods by default) delete everything not in the pack.
//    In other folders remove only files the pack once installed but no longer has.
// 4. Files marked "once" (e.g. options.txt) are placed only if missing — player's settings stay.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::auth::Session;
use crate::config::{backend, paths};
use crate::errors::{Code, LErr, LResult};
use crate::i18n::{t, tv};
use crate::minecraft::Report;
use crate::net::{self, Algo, DlOptions, DlTask, ProgressInfo, HTTP};

#[derive(Deserialize)]
struct PackFile {
    path: String,
    sha1: String,
    size: u64,
    url: String,
    #[serde(default)]
    once: bool,
}

#[derive(Deserialize)]
struct Manifest {
    strict: Vec<String>,
    files: Vec<PackFile>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct CacheEntry {
    size: u64,
    mtime_ms: f64,
    sha1: String,
}

/// What the launcher remembers about the game folder: file checksums and which files came from the pack
#[derive(Serialize, Deserialize, Default)]
struct PackState {
    #[serde(default)]
    hashes: HashMap<String, CacheEntry>,
    #[serde(default)]
    managed: Vec<String>,
}

const CACHE_FILE: &str = ".vyrii-hashes.json";

/// Does the address lead to our backend (only there the player's token may be sent)
fn same_origin(u: &str) -> bool {
    match (url::Url::parse(u), url::Url::parse(backend())) {
        (Ok(a), Ok(b)) => a.origin() == b.origin(),
        _ => false,
    }
}

/// A path from the manifest is safe: relative, no "..", no odd characters
fn safe_rel(rel: &str) -> bool {
    if rel.is_empty() || rel.starts_with('/') || rel.contains('\\') {
        return false;
    }
    let b = rel.as_bytes();
    if b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
        return false;
    }
    rel.split('/').all(|p| !p.is_empty() && p != "." && p != ".." && !p.contains(':') && !p.chars().any(|c| c.is_control()))
}

/// Folders the pack may fully control (everything else there is removed).
/// Worlds, screenshots and player settings are never on this list — the server can't wipe them.
const STRICT_ALLOWED: &[&str] = &["mods", "coremods", "config", "scripts", "resourcepacks", "shaderpacks", "kubejs", "defaultconfigs"];

fn strict_allowed(dir: &str) -> bool {
    let top = dir.split('/').next().unwrap_or("").to_lowercase();
    STRICT_ALLOWED.contains(&top.as_str())
}

fn is_sha1(s: &str) -> bool {
    s.len() == 40 && s.bytes().all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f'))
}

fn join_rel(root: &Path, rel: &str) -> PathBuf {
    rel.split('/').fold(root.to_path_buf(), |p, part| p.join(part))
}

fn mtime_ms(m: &std::fs::Metadata) -> f64 {
    m.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

async fn fetch_manifest(server_id: &str, session: &Session) -> LResult<Manifest> {
    let url = format!("{}/api/servers/{}/manifest", backend(), url::form_urlencoded::byte_serialize(server_id.as_bytes()).collect::<String>());
    let res = HTTP.get(&url).bearer_auth(&session.access_token).send().await.map_err(|e| {
        LErr::new(Code::Offline, tv("err.packUnavailable", &[("status", "—".into())])).with_cause(e)
    })?;
    match res.status().as_u16() {
        423 => return Err(LErr::new(Code::Maintenance, "maintenance")),
        401 => return Err(LErr::new(Code::Auth, t("session.expired"))),
        s if !(200..300).contains(&s) => {
            return Err(LErr::new(Code::Unavailable, tv("err.packUnavailable", &[("status", s.to_string())])))
        }
        _ => {}
    }
    serde_json::from_slice(&res.bytes().await?)
        .map_err(|_| LErr::new(Code::Unavailable, tv("err.packUnavailable", &[("status", "?".into())])))
}

/// All files in a folder (relative paths with "/")
fn list_files(root: &Path, rel: &str, out: &mut Vec<String>) {
    let Ok(rd) = std::fs::read_dir(root.join(rel)) else { return };
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        let r = if rel.is_empty() { name } else { format!("{rel}/{name}") };
        if e.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            list_files(root, &r, out);
        } else {
            out.push(r);
        }
    }
}

pub struct SyncResult {
    pub downloaded: u64,
    pub removed: u64,
}

/// Check and sync the server pack. Called before every game launch.
/// verify — don't trust saved checksums, recompute each file ("Verify files" button).
pub async fn sync_pack(server_id: &str, session: &Session, report: Report, verify: bool) -> LResult<SyncResult> {
    report(t("stage.packCheck"), None);
    let manifest = fetch_manifest(server_id, session).await?;
    let game_dir = paths().instance(server_id);
    tokio::fs::create_dir_all(&game_dir).await?;

    let cache_path = game_dir.join(CACHE_FILE);
    let mut state: PackState = match tokio::fs::read(&cache_path).await {
        Ok(b) => match serde_json::from_slice::<serde_json::Value>(&b) {
            Ok(v) if v.get("managed").map_or(false, |m| m.is_array()) => serde_json::from_value(v).unwrap_or_default(),
            // Old cache format: only the checksums
            Ok(v) => PackState { hashes: serde_json::from_value(v).unwrap_or_default(), managed: vec![] },
            Err(_) => PackState::default(),
        },
        Err(_) => PackState::default(),
    };

    // 1. Check every file — several at once (checksums are counted in parallel on different processor cores)
    let files: Vec<&PackFile> = manifest.files.iter().filter(|f| safe_rel(&f.path) && is_sha1(&f.sha1)).collect();
    let total = files.len() as u64;
    let items: Vec<(usize, String, String, u64, bool)> =
        files.iter().enumerate().map(|(i, f)| (i, f.path.clone(), f.sha1.clone(), f.size, f.once)).collect();
    let known = Arc::new(state.hashes.clone());
    // (file number, fresh checksum entry, file is fine)
    let results = Arc::new(Mutex::new(Vec::<(usize, Option<CacheEntry>, bool)>::new()));
    let checked = Arc::new(AtomicU64::new(0));
    let last_report = Arc::new(Mutex::new(None::<Instant>));
    {
        let game_dir = game_dir.clone();
        let results = results.clone();
        let report = report.clone();
        let stage = t("stage.packCheck");
        net::pool(items, if verify { 4 } else { 16 }, move |(i, path, sha1, size, once): (usize, String, String, u64, bool)| {
            let (game_dir, known, results, checked, last_report, report, stage) = (
                game_dir.clone(),
                known.clone(),
                results.clone(),
                checked.clone(),
                last_report.clone(),
                report.clone(),
                stage.clone(),
            );
            async move {
                let dest = join_rel(&game_dir, &path);
                let mut ok = false;
                let mut entry = None;
                if let Ok(meta) = tokio::fs::metadata(&dest).await {
                    if once {
                        ok = true; // already there — don't touch the player's settings
                    } else if meta.len() == size {
                        let mt = mtime_ms(&meta);
                        let cached = known.get(&path).filter(|c| !verify && c.size == meta.len() && c.mtime_ms == mt).map(|c| c.sha1.clone());
                        let h = match cached {
                            Some(h) => h,
                            None => net::hash_file(&dest, Algo::Sha1).await.unwrap_or_default(),
                        };
                        ok = h == sha1;
                        entry = Some(CacheEntry { size: meta.len(), mtime_ms: mt, sha1: h });
                    }
                }
                results.lock().unwrap().push((i, entry, ok));
                // Progress no more often than every 150 ms (and always at the end)
                let done = checked.fetch_add(1, Ordering::SeqCst) + 1;
                let due = {
                    let mut last = last_report.lock().unwrap();
                    let due = done == total || last.map_or(true, |at| at.elapsed() >= Duration::from_millis(150));
                    if due {
                        *last = Some(Instant::now());
                    }
                    due
                };
                if due {
                    report(stage, Some(ProgressInfo { done, total, checking: Some(true), ..Default::default() }));
                }
                Ok(())
            }
        })
        .await?;
    }
    let mut results = std::mem::take(&mut *results.lock().unwrap());
    results.sort_by_key(|r| r.0);

    let mut tasks: Vec<DlTask> = Vec::new();
    let mut task_rel: Vec<String> = Vec::new();
    for (i, entry, ok) in results {
        let f = files[i];
        if let Some(e) = entry {
            state.hashes.insert(f.path.clone(), e);
        }
        let dest = join_rel(&game_dir, &f.path);
        if !ok {
            let mut task = DlTask::new(f.url.clone(), dest).sha1(Some(f.sha1.clone())).size(Some(f.size));
            task.force = true;
            // Pack files are for our players only. The token goes only to our backend, nowhere else.
            if same_origin(&f.url) {
                task.headers.push(("Authorization".into(), format!("Bearer {}", session.access_token)));
            }
            tasks.push(task);
            task_rel.push(f.path.clone());
        }
    }

    // 2. Download what is missing or changed
    let downloaded = tasks.len() as u64;
    if !tasks.is_empty() {
        let r = report.clone();
        let stage = t("stage.packDownload");
        let progress: net::Progress = std::sync::Arc::new(move |p: ProgressInfo| r(stage.clone(), Some(p)));
        let dests: Vec<(PathBuf, String)> = tasks.iter().map(|t| (t.dest.clone(), t.sha1.clone().unwrap_or_default())).collect();
        net::download_all(tasks, progress, DlOptions { concurrency: Some(8), verify: false }).await?;
        for ((dest, sha1), rel) in dests.into_iter().zip(task_rel) {
            if let Ok(meta) = tokio::fs::metadata(&dest).await {
                state.hashes.insert(rel, CacheEntry { size: meta.len(), mtime_ms: mtime_ms(&meta), sha1 });
            }
        }
    }

    // 3. Remove pack files that are no longer in the pack
    let wanted: HashSet<String> = files.iter().map(|f| f.path.to_lowercase()).collect();
    let mut removed = 0u64;
    for rel in std::mem::take(&mut state.managed) {
        if !safe_rel(&rel) || wanted.contains(&rel.to_lowercase()) {
            continue;
        }
        let full = join_rel(&game_dir, &rel);
        if full.exists() {
            let _ = tokio::fs::remove_file(&full).await;
            removed += 1;
        }
        state.hashes.remove(&rel);
    }

    // 3½. "Strict" folders (mods by default) — delete everything not in the pack
    for dir in manifest.strict.iter().filter(|d| safe_rel(d) && strict_allowed(d)) {
        let mut found = Vec::new();
        list_files(&join_rel(&game_dir, dir), "", &mut found);
        for rel in found {
            let full = format!("{dir}/{rel}");
            if !wanted.contains(&full.to_lowercase()) {
                let _ = tokio::fs::remove_file(join_rel(&game_dir, &full)).await;
                state.hashes.remove(&full);
                removed += 1;
            }
        }
    }

    // Remember what came from the pack ("once" files belong to the player after the first time)
    state.managed = files.iter().filter(|f| !f.once).map(|f| f.path.clone()).collect();
    if let Ok(text) = serde_json::to_string(&state) {
        let _ = tokio::fs::write(&cache_path, text).await;
    }
    Ok(SyncResult { downloaded, removed })
}
