// Launcher log: %APPDATA%\vyrii-launcher\launcher.log
// Errors with details are written here, so the player can send the file to the admins.

use std::io::Write;
use std::path::PathBuf;

use crate::config;

const MAX_BYTES: u64 = 2 * 1024 * 1024;

pub fn launcher_log_path() -> PathBuf {
    config::user_data().join("launcher.log")
}

pub fn write(level: &str, text: &str) {
    let file = launcher_log_path();
    if let Some(dir) = file.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    // Don't let the log grow: the old one goes to launcher.old.log
    if let Ok(m) = std::fs::metadata(&file) {
        if m.len() > MAX_BYTES {
            let _ = std::fs::rename(&file, file.with_file_name("launcher.old.log"));
        }
    }
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&file) {
        let _ = writeln!(f, "{} [{}] {}", chrono::Utc::now().to_rfc3339(), level, text);
    }
}

pub fn info(text: impl AsRef<str>) {
    write("info", text.as_ref());
}
pub fn warn(text: impl AsRef<str>) {
    write("warn", text.as_ref());
}
pub fn error(text: impl AsRef<str>) {
    write("error", text.as_ref());
}
