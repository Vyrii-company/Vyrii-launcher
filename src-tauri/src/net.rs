// Downloading files with checksum verification and progress (MB and speed).

use std::collections::{HashMap, VecDeque};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde::de::DeserializeOwned;
use serde::Serialize;
use sha1::{Digest, Sha1};
use sha2::{Sha256, Sha512};
use tokio::io::AsyncWriteExt;

use crate::config::LAUNCHER_VERSION;
use crate::errors::{Code, LErr, LResult};
use crate::i18n::tv;

pub static HTTP: LazyLock<reqwest::Client> = LazyLock::new(|| {
    reqwest::Client::builder()
        .user_agent(format!("Vyrii-Launcher/{LAUNCHER_VERSION}"))
        .connect_timeout(Duration::from_secs(20))
        .read_timeout(Duration::from_secs(60))
        .build()
        .expect("http client")
});

/// Descriptions (JSON) are small; anything bigger is a broken or malicious answer
const MAX_JSON_SIZE: u64 = 64 * 1024 * 1024;

pub async fn get_json<T: DeserializeOwned>(url: &str) -> LResult<T> {
    let res = HTTP.get(url).send().await.map_err(|e| {
        LErr::new(Code::Offline, tv("err.http", &[("status", "—".into()), ("url", url.into())])).with_cause(e)
    })?;
    if !res.status().is_success() {
        return Err(LErr::new(
            Code::Unavailable,
            tv("err.http", &[("status", res.status().as_u16().to_string()), ("url", url.into())]),
        ));
    }
    if res.content_length().unwrap_or(0) > MAX_JSON_SIZE {
        return Err(LErr::new(Code::Unavailable, tv("err.http", &[("status", "size".into()), ("url", url.into())])));
    }
    let bytes = res.bytes().await.map_err(LErr::from)?;
    Ok(serde_json::from_slice(&bytes)?)
}

/// Largest file we download when the expected size is not known
const MAX_UNKNOWN_SIZE: usize = 1024 * 1024 * 1024;

#[derive(Clone)]
pub struct DlTask {
    pub url: String,
    pub dest: PathBuf,
    pub sha1: Option<String>,
    pub size: Option<u64>,
    /// Download even if the file exists (the check was done beforehand)
    pub force: bool,
    /// Extra headers (e.g. a token for pack files)
    pub headers: Vec<(String, String)>,
}

impl DlTask {
    pub fn new(url: impl Into<String>, dest: PathBuf) -> Self {
        DlTask { url: url.into(), dest, sha1: None, size: None, force: false, headers: vec![] }
    }
    pub fn sha1(mut self, s: Option<String>) -> Self {
        self.sha1 = s;
        self
    }
    pub fn size(mut self, s: Option<u64>) -> Self {
        self.size = s;
        self
    }
}

/// Progress: first checking files (checking), then downloading (bytes/totalBytes/speed)
#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgressInfo {
    pub done: u64,
    pub total: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checking: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_bytes: Option<u64>,
    /// Bytes per second
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speed: Option<f64>,
}

pub type Progress = Arc<dyn Fn(ProgressInfo) + Send + Sync>;

pub fn no_progress() -> Progress {
    Arc::new(|_| {})
}

#[derive(Clone, Default)]
pub struct DlOptions {
    pub concurrency: Option<usize>,
    /// Full check: hash every file even if the size matches
    pub verify: bool,
}

pub enum Algo {
    Sha1,
    Sha256,
    Sha512Base64,
}

/// Checksum of a file (runs in a background thread so the launcher doesn't freeze)
pub async fn hash_file(file: &Path, algo: Algo) -> LResult<String> {
    let file = file.to_path_buf();
    tokio::task::spawn_blocking(move || -> LResult<String> {
        let mut f = std::fs::File::open(&file)?;
        let mut buf = vec![0u8; 1 << 16];
        macro_rules! run {
            ($h:expr) => {{
                let mut h = $h;
                loop {
                    let n = f.read(&mut buf)?;
                    if n == 0 {
                        break;
                    }
                    h.update(&buf[..n]);
                }
                h.finalize()
            }};
        }
        Ok(match algo {
            Algo::Sha1 => hex::encode(run!(Sha1::new())),
            Algo::Sha256 => hex::encode(run!(Sha256::new())),
            Algo::Sha512Base64 => {
                use base64::Engine;
                base64::engine::general_purpose::STANDARD.encode(run!(Sha512::new()))
            }
        })
    })
    .await
    .map_err(|e| LErr::new(Code::Unknown, e.to_string()))?
}

/// Does the file need (re)downloading? Normally by size (fast), on full check by checksum.
async fn needs_download(task: &DlTask, verify: bool) -> bool {
    let Ok(meta) = tokio::fs::metadata(&task.dest).await else { return true };
    if let Some(size) = task.size {
        if meta.len() != size {
            return true;
        }
    }
    if let Some(sha1) = &task.sha1 {
        if verify || task.size.is_none() {
            return match hash_file(&task.dest, Algo::Sha1).await {
                Ok(h) => &h != sha1,
                Err(_) => true,
            };
        }
    }
    false
}

/// Download one file. on_bytes — how many bytes just arrived (negative — rollback of a failed attempt).
/// The file is written to disk as it arrives (into "<name>.part"), not kept in memory.
async fn download_one(task: &DlTask, on_bytes: &(dyn Fn(i64) + Send + Sync)) -> LResult<()> {
    let tmp = PathBuf::from(format!("{}.part", task.dest.display()));
    let mut last: Option<LErr> = None;
    for attempt in 1..=3u64 {
        let mut received: i64 = 0;
        let result: LResult<()> = async {
            let mut req = HTTP.get(&task.url);
            for (k, v) in &task.headers {
                req = req.header(k, v);
            }
            let mut res = req.send().await?;
            let status = res.status().as_u16();
            if !res.status().is_success() {
                let code = if status == 401 || status == 403 { Code::Auth } else { Code::Unavailable };
                return Err(LErr::new(code, format!("HTTP {status}")));
            }
            if let Some(dir) = task.dest.parent() {
                tokio::fs::create_dir_all(dir).await?;
            }
            let mut out = tokio::io::BufWriter::with_capacity(256 * 1024, tokio::fs::File::create(&tmp).await?);
            let mut hash = Sha1::new();
            let mut written: usize = 0;
            // Never accept more than the file should weigh (or 1 GB if the size is unknown)
            let limit = task.size.map(|s| s as usize).unwrap_or(MAX_UNKNOWN_SIZE);
            while let Some(chunk) = res.chunk().await? {
                if written + chunk.len() > limit {
                    return Err(LErr::new(Code::Corrupt, crate::i18n::t("err.corrupt")));
                }
                hash.update(&chunk);
                out.write_all(&chunk).await?;
                written += chunk.len();
                received += chunk.len() as i64;
                on_bytes(chunk.len() as i64);
            }
            out.flush().await?;
            drop(out);
            if let Some(sha1) = &task.sha1 {
                if &hex::encode(hash.finalize()) != sha1 {
                    return Err(LErr::new(Code::Corrupt, crate::i18n::t("err.corrupt")));
                }
            }
            tokio::fs::rename(&tmp, &task.dest).await?;
            Ok::<(), LErr>(())
        }
        .await;
        match result {
            Ok(()) => return Ok(()),
            Err(e) => {
                on_bytes(-received);
                let stop = matches!(e.code, Code::Disk | Code::Locked | Code::Auth);
                last = Some(e);
                // No space or file access — retrying won't help
                if stop {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(700 * attempt)).await;
            }
        }
    }
    // Don't leave a half-downloaded file behind
    let _ = tokio::fs::remove_file(&tmp).await;
    let e = last.unwrap_or_else(|| LErr::new(Code::Unknown, "download failed"));
    Err(LErr::new(e.code, tv("err.download", &[("url", task.url.clone()), ("error", e.message.clone())]))
        .with_cause(e.full()))
}

/// Speed meter: average over the last 3 seconds
struct SpeedMeter {
    samples: VecDeque<(Instant, u64)>,
}
impl SpeedMeter {
    fn measure(&mut self, bytes: u64) -> f64 {
        let now = Instant::now();
        self.samples.push_back((now, bytes));
        while self.samples.len() > 2 && now.duration_since(self.samples[0].0) > Duration::from_secs(3) {
            self.samples.pop_front();
        }
        let (at, b) = self.samples[0];
        let dt = now.duration_since(at).as_secs_f64();
        if dt > 0.3 { (bytes.saturating_sub(b)) as f64 / dt } else { 0.0 }
    }
}

/// Run `f` for every item in parallel (no more than `limit` at once). Stops at the first error.
pub async fn pool<T, F, Fut>(items: Vec<T>, limit: usize, f: F) -> LResult<()>
where
    T: Send + 'static,
    F: Fn(T) -> Fut + Send + Sync + 'static,
    Fut: std::future::Future<Output = LResult<()>> + Send + 'static,
{
    let queue = Arc::new(Mutex::new(items.into_iter().collect::<VecDeque<T>>()));
    let f = Arc::new(f);
    let mut set = tokio::task::JoinSet::new();
    for _ in 0..limit.max(1) {
        let queue = queue.clone();
        let f = f.clone();
        set.spawn(async move {
            loop {
                let next = queue.lock().unwrap().pop_front();
                let Some(item) = next else { return Ok::<(), LErr>(()) };
                f(item).await?;
            }
        });
    }
    let mut first_err: Option<LErr> = None;
    while let Some(r) = set.join_next().await {
        let r = r.map_err(|e| LErr::new(Code::Unknown, e.to_string())).and_then(|x| x);
        if let Err(e) = r {
            if first_err.is_none() {
                first_err = Some(e);
                queue.lock().unwrap().clear();
            }
        }
    }
    first_err.map_or(Ok(()), Err)
}

struct Reporter {
    last: Mutex<Option<Instant>>,
    cb: Progress,
}
impl Reporter {
    fn report(&self, p: ProgressInfo, force: bool) {
        let mut last = self.last.lock().unwrap();
        let now = Instant::now();
        if !force {
            if let Some(l) = *last {
                if now.duration_since(l) < Duration::from_millis(150) {
                    return;
                }
            }
        }
        *last = Some(now);
        drop(last);
        (self.cb)(p);
    }
}

/// Download many files. First check which are missing, then download only those.
/// Returns how many files were downloaded.
pub async fn download_all(tasks: Vec<DlTask>, on_progress: Progress, opts: DlOptions) -> LResult<u64> {
    // Unique by destination (the last one wins, like Map in JS)
    let mut by_dest: HashMap<PathBuf, usize> = HashMap::new();
    let mut unique: Vec<DlTask> = Vec::new();
    for task in tasks {
        if let Some(&i) = by_dest.get(&task.dest) {
            unique[i] = task;
        } else {
            by_dest.insert(task.dest.clone(), unique.len());
            unique.push(task);
        }
    }
    let total = unique.len() as u64;
    let verify = opts.verify;
    let reporter = Arc::new(Reporter { last: Mutex::new(None), cb: on_progress });

    // 1. Check: which files are missing or damaged
    reporter.report(ProgressInfo { done: 0, total, checking: Some(true), ..Default::default() }, true);
    let todo = Arc::new(Mutex::new(Vec::<DlTask>::new()));
    let checked = Arc::new(Mutex::new(0u64));
    {
        let todo = todo.clone();
        let reporter = reporter.clone();
        pool(unique, if verify { 4 } else { 32 }, move |task: DlTask| {
            let todo = todo.clone();
            let checked = checked.clone();
            let reporter = reporter.clone();
            async move {
                if task.force || needs_download(&task, verify).await {
                    todo.lock().unwrap().push(task);
                }
                let done = {
                    let mut c = checked.lock().unwrap();
                    *c += 1;
                    *c
                };
                reporter.report(ProgressInfo { done, total, checking: Some(true), ..Default::default() }, false);
                Ok(())
            }
        })
        .await?;
    }
    let todo: Vec<DlTask> = std::mem::take(&mut *todo.lock().unwrap());
    let count = todo.len() as u64;

    // 2. Download only what is needed
    if count > 0 {
        let total_bytes: u64 = todo.iter().map(|t| t.size.unwrap_or(0)).sum();
        struct St {
            bytes: i64,
            done: u64,
            speed: SpeedMeter,
        }
        let st = Arc::new(Mutex::new(St { bytes: 0, done: 0, speed: SpeedMeter { samples: VecDeque::new() } }));
        let snapshot = {
            let st = st.clone();
            let reporter = reporter.clone();
            Arc::new(move |force: bool| {
                let p = {
                    let mut s = st.lock().unwrap();
                    let bytes = s.bytes.max(0) as u64;
                    let speed = s.speed.measure(bytes);
                    ProgressInfo {
                        done: s.done,
                        total: count,
                        checking: None,
                        bytes: Some(bytes),
                        total_bytes: Some(total_bytes.max(bytes)),
                        speed: Some(speed),
                    }
                };
                reporter.report(p, force);
            })
        };
        snapshot(true);
        {
            let st = st.clone();
            let snapshot = snapshot.clone();
            pool(todo, opts.concurrency.unwrap_or(16), move |task: DlTask| {
                let st = st.clone();
                let snapshot = snapshot.clone();
                async move {
                    let on_bytes = {
                        let st = st.clone();
                        let snapshot = snapshot.clone();
                        move |n: i64| {
                            st.lock().unwrap().bytes += n;
                            snapshot(false);
                        }
                    };
                    download_one(&task, &on_bytes).await?;
                    st.lock().unwrap().done += 1;
                    snapshot(false);
                    Ok(())
                }
            })
            .await?;
        }
        snapshot(true);
    }
    Ok(count)
}

/// "group:artifact:version[:classifier][@ext]" → path in a maven repository
pub fn maven_path(name: &str) -> String {
    let (coords, ext) = match name.split_once('@') {
        Some((c, e)) => (c, e),
        None => (name, "jar"),
    };
    let parts: Vec<&str> = coords.split(':').collect();
    let group = parts.first().copied().unwrap_or("");
    let artifact = parts.get(1).copied().unwrap_or("");
    let version = parts.get(2).copied().unwrap_or("");
    let file = match parts.get(3) {
        Some(c) => format!("{artifact}-{version}-{c}.{ext}"),
        None => format!("{artifact}-{version}.{ext}"),
    };
    format!("{}/{artifact}/{version}/{file}", group.replace('.', "/"))
}
