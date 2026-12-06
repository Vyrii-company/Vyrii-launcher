// Launcher translations. Texts live in lang.json (Ukrainian, English, Belarusian).
// Ukrainian is the main language: missing keys are taken from it.

use std::collections::HashMap;
use std::sync::LazyLock;

use crate::settings;

type Dict = HashMap<String, String>;

static DICTS: LazyLock<HashMap<String, Dict>> =
    LazyLock::new(|| serde_json::from_str(include_str!("../lang.json")).expect("lang.json"));

/// Language names for the settings (each in its own language)
pub fn language_names() -> serde_json::Value {
    serde_json::json!({ "uk": "Українська", "en": "English", "be": "Беларуская" })
}

/// Game language (options.txt) matching the launcher language
pub fn minecraft_lang(lang: &str) -> &'static str {
    match lang {
        "en" => "en_us",
        "be" => "be_by",
        _ => "uk_ua",
    }
}

/// Dictionary of the current language (missing keys come from Ukrainian)
pub fn dictionary() -> Dict {
    let lang = settings::get().language;
    let mut d = DICTS.get("uk").cloned().unwrap_or_default();
    if let Some(extra) = DICTS.get(&lang) {
        for (k, v) in extra {
            d.insert(k.clone(), v.clone());
        }
    }
    d
}

/// Translate a key and fill values: tv("servers.online", &[("n", "3".into())])
pub fn tv(key: &str, vars: &[(&str, String)]) -> String {
    let lang = settings::get().language;
    let text = DICTS
        .get(&lang)
        .and_then(|d| d.get(key))
        .or_else(|| DICTS.get("uk").and_then(|d| d.get(key)))
        .cloned()
        .unwrap_or_else(|| key.to_string());
    let mut out = text;
    for (k, v) in vars {
        out = out.replace(&format!("{{{k}}}"), v);
    }
    out
}

pub fn t(key: &str) -> String {
    tv(key, &[])
}
