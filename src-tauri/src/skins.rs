// Default skins (Steve — classic model, Alex — slim) for the preview in the launcher,
// when the player hasn't uploaded their own skin yet.
//
// The textures are NOT part of the launcher: we take them from the Minecraft game file (client .jar)
// that the launcher already downloaded from Mojang.

use std::sync::Mutex;

use base64::Engine;
use serde::Serialize;

use crate::config::paths;

#[derive(Clone, Default, Serialize)]
pub struct DefaultSkins {
    pub classic: Option<String>,
    pub slim: Option<String>,
}

static CACHE: Mutex<Option<DefaultSkins>> = Mutex::new(None);

const CLASSIC: &str = "assets/minecraft/textures/entity/player/wide/steve.png";
const SLIM: &str = "assets/minecraft/textures/entity/player/slim/alex.png";

fn data_url(png: &[u8]) -> String {
    format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(png))
}

/// Default skins as data:URL (None — the game is not downloaded yet)
pub fn get_default() -> DefaultSkins {
    if let Some(c) = CACHE.lock().unwrap().as_ref() {
        if c.classic.is_some() && c.slim.is_some() {
            return c.clone();
        }
    }
    let mut result = DefaultSkins::default();
    let dir = paths().versions;
    let mut versions: Vec<String> = match std::fs::read_dir(&dir) {
        Ok(rd) => rd.flatten().map(|e| e.file_name().to_string_lossy().to_string()).collect(),
        Err(_) => return result,
    };
    // Take the newest installed game version (modern versions have both Steve and Alex)
    versions.sort();
    versions.reverse();
    for v in versions {
        let Ok(jar) = std::fs::read(dir.join(&v).join(format!("{v}.jar"))) else { continue };
        if result.classic.is_none() {
            result.classic = crate::ziputil::read_entry(&jar, CLASSIC).map(|b| data_url(&b));
        }
        if result.slim.is_none() {
            result.slim = crate::ziputil::read_entry(&jar, SLIM).map(|b| data_url(&b));
        }
        if result.classic.is_some() && result.slim.is_some() {
            break;
        }
    }
    *CACHE.lock().unwrap() = Some(result.clone());
    result
}
