// Downloading Java. We use the same Java builds as the official Mojang launcher,
// so players don't have to install anything themselves.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Deserialize;

use crate::config::paths;
use crate::errors::{Code, LErr, LResult};
use crate::i18n::{t, tv};
use crate::net::{self, Algo, DlOptions, DlTask, Progress};

const JAVA_INDEX: &str =
    "https://launchermeta.mojang.com/v1/products/java-runtime/2ec0cc96c44e5a76b9c8b7c39df7210883d12871/all.json";

fn platform_key() -> &'static str {
    let arch = std::env::consts::ARCH;
    if cfg!(windows) {
        match arch {
            "aarch64" => "windows-arm64",
            "x86" => "windows-x86",
            _ => "windows-x64",
        }
    } else if cfg!(target_os = "macos") {
        if arch == "aarch64" { "mac-os-arm64" } else { "mac-os" }
    } else if arch == "x86" {
        "linux-i386"
    } else {
        "linux"
    }
}

#[derive(Deserialize)]
struct Raw {
    url: String,
    sha1: String,
    size: u64,
}
#[derive(Deserialize)]
struct RawDl {
    raw: Raw,
}
#[derive(Deserialize)]
struct RuntimeFile {
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    executable: bool,
    downloads: Option<RawDl>,
}
#[derive(Deserialize)]
struct RuntimeManifest {
    files: HashMap<String, RuntimeFile>,
}
#[derive(Deserialize)]
struct ManifestRef {
    url: String,
}
#[derive(Deserialize)]
struct IndexEntry {
    manifest: ManifestRef,
}

/// Install the needed Java (component from the Minecraft version, e.g. "java-runtime-delta"). Returns the java path.
pub async fn ensure_java(component: &str, progress: Progress, opts: DlOptions) -> LResult<PathBuf> {
    let dir = paths().runtime.join(component);
    let index: HashMap<String, HashMap<String, Vec<IndexEntry>>> = net::get_json(JAVA_INDEX).await?;
    let entry = index
        .get(platform_key())
        .and_then(|m| m.get(component))
        .and_then(|v| v.first())
        .ok_or_else(|| {
            LErr::new(
                Code::Unavailable,
                tv("err.javaUnavailable", &[("component", component.into()), ("platform", platform_key().into())]),
            )
        })?;
    let manifest: RuntimeManifest = net::get_json(&entry.manifest.url).await?;
    let mut tasks = Vec::new();
    let mut executables = Vec::new();
    for (rel, f) in &manifest.files {
        let dest = crate::config::safe_join(&dir, rel)?;
        if f.kind == "directory" {
            tokio::fs::create_dir_all(&dest).await?;
        } else if f.kind == "file" {
            if let Some(d) = &f.downloads {
                tasks.push(DlTask::new(d.raw.url.clone(), dest.clone()).sha1(Some(d.raw.sha1.clone())).size(Some(d.raw.size)));
                if f.executable {
                    executables.push(dest);
                }
            }
        }
        // "link" (symbolic links) are needed only on macOS/Linux — skipped for now
    }
    net::download_all(tasks, progress, opts).await?;
    make_executable(&executables);
    Ok(if cfg!(windows) {
        dir.join("bin").join("javaw.exe")
    } else if cfg!(target_os = "macos") {
        dir.join("jre.bundle").join("Contents").join("Home").join("bin").join("java")
    } else {
        dir.join("bin").join("java")
    })
}

#[cfg(unix)]
fn make_executable(files: &[PathBuf]) {
    use std::os::unix::fs::PermissionsExt;
    for f in files {
        let _ = std::fs::set_permissions(f, std::fs::Permissions::from_mode(0o755));
    }
}
#[cfg(not(unix))]
fn make_executable(_files: &[PathBuf]) {}

// ── Java 8 for old versions (1.16 and below) ────────────────────────────────
// Java 8 from Mojang (jre-legacy) is a 2015 build: it doesn't trust modern certificates
// (incl. Cloudflare in front of vyrii.net), so login via Vyrii in the game would fail.
// So on Windows we take a fresh Java 8 from Eclipse Temurin (official Adoptium builds).

const ADOPTIUM: &str = "https://api.adoptium.net/v3/assets/latest/8/hotspot";

#[derive(Deserialize)]
struct AdoptPackage {
    link: String,
    checksum: String,
    size: u64,
    name: String,
}
#[derive(Deserialize)]
struct AdoptBinary {
    package: Option<AdoptPackage>,
}
#[derive(Deserialize)]
struct AdoptiumAsset {
    release_name: String,
    binary: Option<AdoptBinary>,
}

fn find_java(dir: &Path) -> Option<PathBuf> {
    for e in std::fs::read_dir(dir).ok()?.flatten() {
        let exe = e.path().join("bin").join("javaw.exe");
        if exe.is_file() {
            return Some(exe);
        }
    }
    None
}

fn clean_name(s: &str) -> String {
    s.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')).collect()
}

// Newer Java 8 is looked for at most once a day: the time of the last check is kept in .checked
const CHECK_EVERY_SECS: u64 = 24 * 3600;

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

async fn checked_recently(file: &Path) -> bool {
    let last: u64 = tokio::fs::read_to_string(file).await.ok().and_then(|s| s.trim().parse().ok()).unwrap_or(0);
    let now = now_secs();
    now >= last && now - last < CHECK_EVERY_SECS
}

async fn mark_checked(file: &Path) {
    let _ = tokio::fs::write(file, now_secs().to_string()).await;
}

/// Install Java 8 (Temurin) and return the path to javaw.exe. Not on Windows — Java from Mojang.
pub async fn ensure_java8(progress: Progress, opts: DlOptions) -> LResult<PathBuf> {
    let arch = match std::env::consts::ARCH {
        "x86" => Some("x86"),
        "x86_64" => Some("x64"),
        _ => None,
    };
    let Some(arch) = arch.filter(|_| cfg!(windows)) else {
        return ensure_java("jre-legacy", progress, opts).await;
    };

    let base = paths().runtime.join(format!("temurin-8-{arch}"));
    let ready = base.join(".ready");
    let checked = base.join(".checked");
    let installed = tokio::fs::read_to_string(&ready).await.unwrap_or_default().trim().to_string();

    // Checked for a newer Java today already — play with the installed one
    if !installed.is_empty() && !opts.verify && checked_recently(&checked).await {
        if let Some(exe) = find_java(&base.join(&installed)) {
            return Ok(exe);
        }
    }

    let url = format!("{ADOPTIUM}?architecture={arch}&image_type=jre&os=windows&vendor=eclipse");
    let list: Vec<AdoptiumAsset> = match net::get_json(&url).await {
        Ok(l) => l,
        Err(e) => {
            // No connection to Adoptium — if Java is already there, play with it
            if !installed.is_empty() {
                if let Some(exe) = find_java(&base.join(&installed)) {
                    return Ok(exe);
                }
            }
            return Err(e);
        }
    };
    let asset = list
        .into_iter()
        .find(|a| a.binary.as_ref().and_then(|b| b.package.as_ref()).map_or(false, |p| p.link.ends_with(".zip")))
        .ok_or_else(|| {
            LErr::new(
                Code::Unavailable,
                tv("err.javaUnavailable", &[("component", "temurin-8".into()), ("platform", platform_key().into())]),
            )
        })?;
    let release = clean_name(&asset.release_name);
    let dir = base.join(&release);
    if installed == release && !opts.verify {
        if let Some(exe) = find_java(&dir) {
            mark_checked(&checked).await;
            return Ok(exe);
        }
    }

    // Download the archive, check SHA-256 and unpack
    let pkg = asset.binary.and_then(|b| b.package).expect("checked above");
    let zip_file = base.join(clean_name(&pkg.name));
    net::download_all(vec![DlTask::new(pkg.link.clone(), zip_file.clone()).size(Some(pkg.size))], progress, opts).await?;
    if net::hash_file(&zip_file, Algo::Sha256).await? != pkg.checksum.to_lowercase() {
        let _ = tokio::fs::remove_file(&zip_file).await;
        return Err(LErr::new(Code::Corrupt, t("err.corrupt")));
    }
    let _ = tokio::fs::remove_dir_all(&dir).await;
    let bytes = tokio::fs::read(&zip_file).await?;
    let d2 = dir.clone();
    tokio::task::spawn_blocking(move || crate::ziputil::extract(&bytes, &d2, &|_: &str| true))
        .await
        .map_err(|e| LErr::new(Code::Unknown, e.to_string()))??;
    let _ = tokio::fs::remove_file(&zip_file).await;
    let exe = find_java(&dir)
        .ok_or_else(|| LErr::new(Code::Java, tv("game.javaFailed", &[("error", "javaw.exe not found".into())])))?;
    tokio::fs::write(&ready, &release).await?;

    // Remove old Temurin versions so they don't take space
    if let Ok(rd) = std::fs::read_dir(&base) {
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            if name != release && name != ".ready" && name != ".checked" {
                let p = e.path();
                if p.is_dir() {
                    let _ = std::fs::remove_dir_all(&p);
                } else {
                    let _ = std::fs::remove_file(&p);
                }
            }
        }
    }
    mark_checked(&checked).await;
    Ok(exe)
}
