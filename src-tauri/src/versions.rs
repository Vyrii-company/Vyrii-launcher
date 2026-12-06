// Parsing Minecraft version descriptions (version.json) — rules, libraries, launch arguments.
// No downloads here, only logic.

use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Os {
    pub name: Option<String>,
    pub arch: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Rule {
    pub action: String,
    pub os: Option<Os>,
    pub features: Option<HashMap<String, bool>>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Artifact {
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub url: String,
    pub sha1: Option<String>,
    pub size: Option<u64>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct LibDownloads {
    pub artifact: Option<Artifact>,
    pub classifiers: Option<HashMap<String, Artifact>>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Extract {
    pub exclude: Option<Vec<String>>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Library {
    pub name: String,
    pub url: Option<String>,
    pub sha1: Option<String>,
    pub size: Option<u64>,
    pub downloads: Option<LibDownloads>,
    pub rules: Option<Vec<Rule>>,
    /// Old format (before 1.19): native parts for each OS, e.g. { windows: "natives-windows" }
    pub natives: Option<HashMap<String, String>>,
    /// What NOT to unpack from the native archive (usually "META-INF/")
    pub extract: Option<Extract>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Arguments {
    pub game: Option<Vec<Value>>,
    pub jvm: Option<Vec<Value>>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Download {
    pub url: String,
    pub sha1: Option<String>,
    pub size: Option<u64>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Downloads {
    pub client: Option<Download>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct AssetIndexRef {
    pub id: String,
    pub url: String,
    pub sha1: Option<String>,
    pub size: Option<u64>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JavaVersion {
    #[serde(default)]
    pub component: String,
    #[serde(default)]
    pub major_version: u32,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionJson {
    #[serde(default)]
    pub id: String,
    pub main_class: Option<String>,
    pub inherits_from: Option<String>,
    pub arguments: Option<Arguments>,
    pub minecraft_arguments: Option<String>,
    #[serde(default)]
    pub libraries: Vec<Library>,
    pub downloads: Option<Downloads>,
    pub asset_index: Option<AssetIndexRef>,
    pub java_version: Option<JavaVersion>,
    /// For Forge from our backend
    pub forge: Option<Value>,
}

pub fn os_name() -> &'static str {
    if cfg!(windows) {
        "windows"
    } else if cfg!(target_os = "macos") {
        "osx"
    } else {
        "linux"
    }
}

fn is_x86() -> bool {
    std::env::consts::ARCH == "x86"
}

pub type Features = HashMap<String, bool>;

/// Does the rule fit this computer and the chosen features?
pub fn rules_allow(rules: Option<&Vec<Rule>>, features: &Features) -> bool {
    let Some(rules) = rules.filter(|r| !r.is_empty()) else { return true };
    let mut allowed = false;
    for r in rules {
        if let Some(f) = &r.features {
            if !f.iter().all(|(k, v)| features.get(k).copied().unwrap_or(false) == *v) {
                continue;
            }
        }
        if let Some(os) = &r.os {
            if let Some(n) = &os.name {
                if n != os_name() {
                    continue;
                }
            }
            if os.arch.as_deref() == Some("x86") && !is_x86() {
                continue;
            }
        }
        allowed = r.action == "allow";
    }
    allowed
}

/// Expand an argument list, dropping those that don't fit the rules
pub fn flatten_args(args: Option<&Vec<Value>>, features: &Features) -> Vec<String> {
    let mut out = Vec::new();
    for a in args.into_iter().flatten() {
        match a {
            Value::String(s) => out.push(s.clone()),
            Value::Object(o) => {
                let rules: Option<Vec<Rule>> = o.get("rules").and_then(|r| serde_json::from_value(r.clone()).ok());
                if rules_allow(rules.as_ref(), features) {
                    match o.get("value") {
                        Some(Value::String(s)) => out.push(s.clone()),
                        Some(Value::Array(list)) => {
                            out.extend(list.iter().filter_map(|v| v.as_str().map(String::from)))
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
    out
}

static VAR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\$\{([^}]+)\}").unwrap());

/// Fill in variables like ${auth_player_name}
pub fn substitute(args: &[String], vars: &HashMap<&str, String>) -> Vec<String> {
    args.iter()
        .map(|s| {
            VAR.replace_all(s, |c: &regex::Captures| {
                vars.get(&c[1]).cloned().unwrap_or_else(|| c[0].to_string())
            })
            .into_owned()
        })
        .collect()
}

fn lib_key(name: &str) -> String {
    let coords = name.split('@').next().unwrap_or("");
    let p: Vec<&str> = coords.split(':').collect();
    let g = p.first().copied().unwrap_or("");
    let a = p.get(1).copied().unwrap_or("");
    match p.get(3) {
        Some(c) => format!("{g}:{a}:{c}"),
        None => format!("{g}:{a}"),
    }
}

/// Merge a mod loader description (e.g. Fabric) with the vanilla version it "inherits" from
pub fn merge_versions(child: VersionJson, parent: VersionJson) -> VersionJson {
    let child_keys: HashSet<String> = child.libraries.iter().map(|l| lib_key(&l.name)).collect();
    let arguments = if parent.arguments.is_some() || child.arguments.is_some() {
        let pa = parent.arguments.clone().unwrap_or_default();
        let ca = child.arguments.clone().unwrap_or_default();
        Some(Arguments {
            game: Some([pa.game.unwrap_or_default(), ca.game.unwrap_or_default()].concat()),
            jvm: Some([pa.jvm.unwrap_or_default(), ca.jvm.unwrap_or_default()].concat()),
        })
    } else {
        None
    };
    let mut libraries = child.libraries.clone();
    libraries.extend(parent.libraries.iter().filter(|l| !child_keys.contains(&lib_key(&l.name))).cloned());
    VersionJson {
        id: child.id,
        main_class: child.main_class.or(parent.main_class),
        // Old loaders (Forge 1.7.10) set the whole game argument line themselves
        minecraft_arguments: child.minecraft_arguments.or(parent.minecraft_arguments),
        forge: child.forge.or(parent.forge),
        arguments,
        libraries,
        inherits_from: None,
        downloads: parent.downloads,
        asset_index: parent.asset_index,
        java_version: parent.java_version,
    }
}

/// "1.7.10" → 7, "1.21.1" → 21
pub fn minor_version(mc: &str) -> u32 {
    mc.split('.').nth(1).and_then(|s| s.parse().ok()).unwrap_or(0)
}

/// Language code for options.txt: before 1.11 it is "uk_UA", newer — "uk_ua"
pub fn lang_code(mc: &str, code: &str) -> String {
    if minor_version(mc) < 11 {
        if let Some((a, b)) = code.rsplit_once('_') {
            return format!("{a}_{}", b.to_uppercase());
        }
    }
    code.to_string()
}

/// Which native part of the library to take on this computer (old format)
pub fn native_classifier(lib: &Library) -> Option<String> {
    let c = lib.natives.as_ref()?.get(os_name())?;
    Some(c.replace("${arch}", if is_x86() { "32" } else { "64" }))
}
