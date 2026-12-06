// Launcher configuration and the folders where it keeps files.

use std::path::PathBuf;
use std::sync::LazyLock;

use crate::errors::{Code, LErr, LResult};
use crate::settings;

/// Backend address (website, login, profiles).
/// For tests without the tunnel:  $env:MC_BACKEND_URL="http://localhost:3000"; npm run dev
/// (the variable works only in development builds — so no program on a player's PC can redirect the launcher)
pub static BACKEND_URL: LazyLock<String> = LazyLock::new(|| {
    let from_env = if cfg!(debug_assertions) { std::env::var("MC_BACKEND_URL").ok() } else { None };
    from_env.unwrap_or_else(|| "https://vyrii.net".to_string()).trim_end_matches('/').to_string()
});

pub fn backend() -> &'static str {
    BACKEND_URL.as_str()
}

/// Game files folder name (inside %APPDATA% on Windows)
const GAME_FOLDER: &str = ".vyrii";
/// Sub-folder the launcher creates when the player picks their own game folder
pub const GAME_FOLDER_NAME: &str = "vyrii";
pub const LAUNCHER_NAME: &str = "vyrii";
pub const LAUNCHER_VERSION: &str = env!("CARGO_PKG_VERSION");

/// %APPDATA% (Roaming) on Windows
pub fn app_data() -> PathBuf {
    dirs::config_dir().unwrap_or_else(|| PathBuf::from("."))
}

/// Service folder of the launcher: login, settings, logs (%APPDATA%\vyrii-launcher)
pub fn user_data() -> PathBuf {
    app_data().join("vyrii-launcher")
}

/// Standard game folder — the same as in the Electron launcher, so files are not downloaded twice
pub fn default_game_dir() -> PathBuf {
    app_data().join(GAME_FOLDER)
}

pub struct Paths {
    pub root: PathBuf,
    pub versions: PathBuf,
    pub libraries: PathBuf,
    pub assets: PathBuf,
    pub runtime: PathBuf,
    pub authlib: PathBuf,
}

impl Paths {
    /// Separate game folder for each server: its own mods, settings, screenshots
    pub fn instance(&self, server_id: &str) -> PathBuf {
        self.root.join("instances").join(server_id)
    }
}

pub fn paths() -> Paths {
    let dir = settings::get().game_dir;
    let root = if dir.is_empty() { default_game_dir() } else { PathBuf::from(dir) };
    Paths {
        versions: root.join("versions"),
        libraries: root.join("libraries"),
        assets: root.join("assets"),
        runtime: root.join("runtime"),
        authlib: root.join("authlib-injector.jar"),
        root,
    }
}

/// Move files from older service folders so the player doesn't log in and set everything up again:
/// • vyrii-launcher-rs — the test version of this launcher (login and settings);
/// • mc-project-launcher — the very old name (settings only).
pub fn migrate_old_folders() {
    let dir = user_data();
    let _ = std::fs::create_dir_all(&dir);

    let test = app_data().join("vyrii-launcher-rs");
    if test.is_dir() {
        for f in ["session.bin", "settings.json"] {
            let from = test.join(f);
            if from.is_file() {
                let _ = std::fs::copy(&from, dir.join(f));
            }
        }
        // Rename instead of deleting: nothing is lost, and the move happens only once
        let _ = std::fs::rename(&test, app_data().join("vyrii-launcher-rs.old"));
    }

    let settings = dir.join("settings.json");
    if !settings.exists() {
        let old = app_data().join("mc-project-launcher").join("settings.json");
        if old.is_file() {
            let _ = std::fs::copy(&old, &settings);
        }
    }
}

/// Join a relative path from downloaded data (version descriptions, manifests) to a folder.
/// Refuses anything that could escape the folder: "..", absolute paths, drive letters, odd characters.
pub fn safe_join(base: &std::path::Path, rel: &str) -> LResult<PathBuf> {
    let bad = || LErr::new(Code::Corrupt, format!("unsafe path in downloaded data: {rel}"));
    if rel.is_empty() || rel.starts_with('/') || rel.starts_with('\\') {
        return Err(bad());
    }
    let mut out = base.to_path_buf();
    for part in rel.split(['/', '\\']) {
        if part.is_empty() || part == "." || part == ".." || part.contains(':') || part.chars().any(|c| c.is_control()) {
            return Err(bad());
        }
        out.push(part);
    }
    Ok(out)
}
