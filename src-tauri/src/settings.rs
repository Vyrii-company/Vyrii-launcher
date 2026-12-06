// Player settings. Stored in settings.json (in the launcher's service folder).

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::config;

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ServerSettings {
    /// RAM for the game on this server (MB). 0 = as the server recommends
    pub memory_mb: u64,
}

#[derive(Clone, Copy, Serialize, Deserialize)]
pub struct WindowSize {
    pub width: u32,
    pub height: u32,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub servers: BTreeMap<String, ServerSettings>,
    pub window: Option<WindowSize>,
    pub fullscreen: bool,
    /// "auto" | "high" | "low"
    pub gpu: String,
    /// "" = standard folder (%APPDATA%\.vyrii)
    pub game_dir: String,
    /// "uk" | "en" | "be"
    pub language: String,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            servers: BTreeMap::new(),
            window: None,
            fullscreen: false,
            gpu: "auto".into(),
            game_dir: String::new(),
            language: "uk".into(),
        }
    }
}

static CACHE: Mutex<Option<Settings>> = Mutex::new(None);

fn file() -> std::path::PathBuf {
    config::user_data().join("settings.json")
}

/// Total RAM of the computer in MB — so we never give the game more than there is
#[cfg(windows)]
pub fn total_memory_mb() -> u64 {
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    // SAFETY: plain Windows call with a correctly sized structure
    unsafe {
        let mut st: MEMORYSTATUSEX = std::mem::zeroed();
        st.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
        if GlobalMemoryStatusEx(&mut st) != 0 {
            return st.ullTotalPhys / 1024 / 1024;
        }
    }
    8192
}

#[cfg(not(windows))]
pub fn total_memory_mb() -> u64 {
    std::fs::read_to_string("/proc/meminfo")
        .ok()
        .and_then(|s| {
            s.lines()
                .find(|l| l.starts_with("MemTotal:"))
                .and_then(|l| l.split_whitespace().nth(1)?.parse::<u64>().ok())
        })
        .map(|kb| kb / 1024)
        .unwrap_or(8192)
}

pub fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

fn clamp_mem(v: &Value) -> u64 {
    let n = v.as_f64().unwrap_or(0.0).round();
    let max = total_memory_mb().saturating_sub(1024) as f64;
    n.max(0.0).min(max) as u64
}

/// Bring values to allowed ones (protection against a broken file or odd data from the interface)
pub fn sanitize(raw: &Value) -> Settings {
    let d = Settings::default();
    let mut servers = BTreeMap::new();
    if let Some(obj) = raw.get("servers").and_then(|v| v.as_object()) {
        for (id, v) in obj {
            if valid_id(id) && v.is_object() {
                servers.insert(id.clone(), ServerSettings { memory_mb: clamp_mem(&v["memoryMb"]) });
            }
        }
    }
    let window = raw.get("window").and_then(|w| {
        let width = w.get("width")?.as_f64()?.round();
        let height = w.get("height")?.as_f64()?.round();
        if (640.0..=7680.0).contains(&width) && (360.0..=4320.0).contains(&height) {
            Some(WindowSize { width: width as u32, height: height as u32 })
        } else {
            None
        }
    });
    let pick = |key: &str, allowed: &[&str], def: &str| -> String {
        match raw.get(key).and_then(|v| v.as_str()) {
            Some(s) if allowed.contains(&s) => s.to_string(),
            _ => def.to_string(),
        }
    };
    let game_dir = match raw.get("gameDir").and_then(|v| v.as_str()) {
        Some(s) if Path::new(s).is_absolute() => s.to_string(),
        _ => String::new(),
    };
    Settings {
        servers,
        window,
        fullscreen: raw.get("fullscreen").and_then(|v| v.as_bool()) == Some(true),
        gpu: pick("gpu", &["auto", "high", "low"], &d.gpu),
        game_dir,
        language: pick("language", &["uk", "en", "be"], &d.language),
    }
}

pub fn get() -> Settings {
    let mut c = CACHE.lock().unwrap();
    if c.is_none() {
        let s = std::fs::read_to_string(file())
            .ok()
            .and_then(|t| serde_json::from_str::<Value>(&t).ok())
            .map(|v| sanitize(&v))
            .unwrap_or_default();
        *c = Some(s);
    }
    c.clone().unwrap()
}

/// Merge a patch (JSON object with the same keys as settings.json) and save
pub fn set(patch: &Value) -> Settings {
    let mut merged = serde_json::to_value(get()).unwrap_or(Value::Null);
    if let (Some(m), Some(p)) = (merged.as_object_mut(), patch.as_object()) {
        for (k, v) in p {
            m.insert(k.clone(), v.clone());
        }
    }
    let s = sanitize(&merged);
    let _ = std::fs::create_dir_all(config::user_data());
    if let Ok(text) = serde_json::to_string_pretty(&s) {
        let _ = std::fs::write(file(), text);
    }
    *CACHE.lock().unwrap() = Some(s.clone());
    s
}

pub fn server(id: &str) -> ServerSettings {
    get().servers.get(id).cloned().unwrap_or_default()
}

pub fn set_server(id: &str, memory_mb: u64) -> ServerSettings {
    let mut servers = serde_json::to_value(get().servers).unwrap_or(Value::Null);
    if let Some(m) = servers.as_object_mut() {
        m.insert(id.to_string(), serde_json::json!({ "memoryMb": memory_mb }));
    }
    set(&serde_json::json!({ "servers": servers }));
    server(id)
}
