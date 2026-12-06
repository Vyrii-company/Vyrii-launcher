// Automatic update of the launcher.
//
// On every start the launcher asks https://vyrii.net/updates/latest.yml whether there is a newer version.
// If yes — shows "Updating…", downloads the installer, checks the signature, closes itself,
// installs the new version and opens again.
//
// Works only in the installed launcher, not during development (npm run dev).
//
// Protection against forgery: before installing, the launcher checks the digital signature (latest.sig)
// with the public key built into the launcher (update-key.pem).
// Only tools/publish-launcher.mjs signs it with the secret key, which only the admin has.

use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;

use base64::Engine;
use ed25519_dalek::pkcs8::DecodePublicKey;
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};

use crate::config::{backend, user_data, LAUNCHER_VERSION};
use crate::net::{self, Algo, HTTP};

/// Public key for checking update signatures. Not secret.
const UPDATE_PUBLIC_KEY: &str = include_str!("../update-key.pem");

#[derive(Clone, Serialize)]
#[serde(tag = "state", rename_all = "lowercase")]
pub enum UpdateState {
    Idle,
    Downloading { version: String, percent: u32 },
    Ready { version: String },
    Verifying { version: String },
    Rejected { version: String },
    Error,
}

/// The installer is a few MB; anything much bigger is not ours
const MAX_INSTALLER_SIZE: usize = 300 * 1024 * 1024;

static STATUS: Mutex<UpdateState> = Mutex::new(UpdateState::Idle);

pub fn status() -> UpdateState {
    STATUS.lock().unwrap().clone()
}

/// Is an update running now (then you can't play)
pub fn is_updating() -> bool {
    matches!(status(), UpdateState::Downloading { .. } | UpdateState::Verifying { .. } | UpdateState::Ready { .. })
}

fn log(level: &str, text: &str) {
    use std::io::Write;
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(user_data().join("updater.log")) {
        let _ = writeln!(f, "{} [{level}] {text}", chrono::Utc::now().to_rfc3339());
    }
}

/// latest.yml: version, installer file name and its SHA-512 (base64)
struct Latest {
    version: String,
    file: String,
    sha512: String,
}

fn parse_latest(yml: &str) -> Option<Latest> {
    let field = |key: &str| {
        yml.lines()
            .find_map(|l| l.strip_prefix(key).map(|v| v.trim().trim_matches(|c: char| c == '"' || c == '\'').to_string()))
            .filter(|v| !v.is_empty())
    };
    Some(Latest { version: field("version:")?, file: field("path:")?, sha512: field("sha512:")? })
}

#[derive(Deserialize)]
struct Sig {
    version: Option<String>,
    sha512: Option<String>,
    signature: Option<String>,
}

/// "26.4.10" > "26.4.9"
fn newer(a: &str, b: &str) -> bool {
    let parse = |s: &str| s.split('.').map(|x| x.parse::<u64>().unwrap_or(0)).collect::<Vec<_>>();
    parse(a) > parse(b)
}

/// Check the downloaded installer's signature. None — all good, otherwise — what's wrong.
async fn check_signature(version: &str, file: &PathBuf) -> Option<String> {
    let res = match HTTP.get(format!("{}/updates/latest.sig", backend())).send().await {
        Ok(r) => r,
        Err(e) => return Some(format!("немає зв'язку: {e}")),
    };
    if !res.status().is_success() {
        return Some(format!("немає файлу підпису (HTTP {})", res.status().as_u16()));
    }
    let sig: Sig = match res.json().await {
        Ok(s) => s,
        Err(e) => return Some(format!("дивний файл підпису: {e}")),
    };
    if sig.version.as_deref() != Some(version) {
        return Some(format!("підпис для іншої версії ({:?} замість {version})", sig.version));
    }
    let hash = match net::hash_file(file, Algo::Sha512Base64).await {
        Ok(h) => h,
        Err(e) => return Some(e.message),
    };
    if sig.sha512.as_deref() != Some(hash.as_str()) {
        return Some("контрольна сума інсталятора не збігається з підписаною".into());
    }
    let key = match VerifyingKey::from_public_key_pem(UPDATE_PUBLIC_KEY.trim()) {
        Ok(k) => k,
        Err(e) => return Some(format!("ключ перевірки пошкоджений: {e}")),
    };
    let raw = base64::engine::general_purpose::STANDARD.decode(sig.signature.unwrap_or_default()).unwrap_or_default();
    let Ok(signature) = Signature::from_slice(&raw) else {
        return Some("підпис неправильний — можливо, файл підмінено".into());
    };
    let message = format!("vyrii-launcher-update\n{version}\n{hash}");
    if key.verify(message.as_bytes(), &signature).is_ok() {
        None
    } else {
        Some("підпис неправильний — можливо, файл підмінено".into())
    }
}

/// Check and, if needed, install an update.
/// notify — show the state in the interface; game_running — is the game running now
/// (then installation waits until the player leaves the game); quit — close the launcher.
pub async fn run(
    notify: impl Fn(UpdateState) + Send + Sync + 'static,
    game_running: impl Fn() -> bool + Send + Sync + 'static,
    quit: impl Fn() + Send + Sync + 'static,
) {
    let set = |s: UpdateState| {
        *STATUS.lock().unwrap() = s.clone();
        notify(s);
    };
    log("info", &format!("Лаунчер {LAUNCHER_VERSION}: перевіряю оновлення"));

    let yml = async {
        let res = HTTP.get(format!("{}/updates/latest.yml", backend())).send().await.map_err(|e| e.to_string())?;
        if !res.status().is_success() {
            return Err(format!("HTTP {}", res.status().as_u16()));
        }
        res.text().await.map_err(|e| e.to_string())
    };
    let latest = match yml.await.map(|t| parse_latest(&t)) {
        Ok(Some(l)) => l,
        Ok(None) => {
            log("warn", "latest.yml має дивний вигляд");
            return;
        }
        Err(e) => {
            // No connection — not a problem, the launcher just works; we'll try next time
            log("info", &format!("Не вдалося перевірити оновлення: {e}"));
            return;
        }
    };
    if !newer(&latest.version, LAUNCHER_VERSION) {
        return;
    }
    let version = latest.version.clone();
    let file_name: String = latest.file.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')).collect();
    if !file_name.to_lowercase().ends_with(".exe") || file_name.starts_with('.') {
        log("warn", "latest.yml: дивна назва інсталятора");
        return;
    }
    // A fresh folder with a random name for each update, so nothing else can slip a file in its place
    let mut rnd = [0u8; 8];
    rand::RngCore::fill_bytes(&mut rand::thread_rng(), &mut rnd);
    let folder = std::env::temp_dir().join(format!("vyrii-update-{}", hex::encode(rnd)));
    if let Err(e) = tokio::fs::create_dir_all(&folder).await {
        log("error", &format!("Не вдалося створити тимчасову папку: {e}"));
        return;
    }
    let dest = folder.join(&file_name);
    set(UpdateState::Downloading { version: version.clone(), percent: 0 });

    // Download with percent
    let download = async {
        let mut res = HTTP.get(format!("{}/updates/{}", backend(), file_name)).send().await.map_err(|e| e.to_string())?;
        if !res.status().is_success() {
            return Err(format!("HTTP {}", res.status().as_u16()));
        }
        let total = res.content_length().unwrap_or(0);
        let mut data = Vec::new();
        let mut last = 0u32;
        while let Some(chunk) = res.chunk().await.map_err(|e| e.to_string())? {
            if data.len() + chunk.len() > MAX_INSTALLER_SIZE {
                return Err("інсталятор завеликий".to_string());
            }
            data.extend_from_slice(&chunk);
            if total > 0 {
                let p = (data.len() as u64 * 100 / total) as u32;
                if p != last {
                    last = p;
                    set(UpdateState::Downloading { version: version.clone(), percent: p });
                }
            }
        }
        tokio::fs::write(&dest, &data).await.map_err(|e| e.to_string())?;
        Ok::<(), String>(())
    };
    if let Err(e) = download.await {
        log("error", &format!("Помилка оновлення: {e}"));
        set(UpdateState::Error);
        return;
    }
    if net::hash_file(&dest, Algo::Sha512Base64).await.ok().as_deref() != Some(latest.sha512.as_str()) {
        log("error", "Контрольна сума завантаженого інсталятора не збігається з latest.yml");
    }

    set(UpdateState::Verifying { version: version.clone() });
    if let Some(problem) = check_signature(&version, &dest).await {
        log("error", &format!("Оновлення {version} НЕ встановлено: {problem}"));
        let _ = tokio::fs::remove_file(&dest).await;
        set(UpdateState::Rejected { version });
        return;
    }
    set(UpdateState::Ready { version: version.clone() });
    log("info", &format!("Оновлення {version} завантажено, підпис правильний — встановлюю"));
    // While the game runs — don't touch the launcher; install after the player leaves the game
    while game_running() {
        tokio::time::sleep(Duration::from_secs(5)).await;
    }
    // Give the player 2 seconds to see "Update ready", then start the installer (small progress window)
    tokio::time::sleep(Duration::from_secs(2)).await;
    match std::process::Command::new(&dest).arg("/P").arg("/R").spawn() {
        Ok(_) => quit(),
        Err(e) => {
            log("error", &format!("Не вдалося запустити інсталятор: {e}"));
            set(UpdateState::Error);
        }
    }
}
