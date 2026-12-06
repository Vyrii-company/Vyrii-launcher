// authlib-injector — a small library that "redirects" the game from Mojang servers to our backend.
// https://github.com/yushijinhun/authlib-injector (AGPL-3.0)
//
// The file is built into the launcher (resources/authlib-injector.jar, prepared by scripts/authlib.mjs),
// so players never download it from a third-party site: it arrives only inside the signed launcher.

use std::path::PathBuf;
use std::sync::LazyLock;

use sha2::{Digest, Sha256};

use crate::config::paths;
use crate::errors::LResult;
use crate::net::{self, Algo};

const JAR: &[u8] = include_bytes!("../resources/authlib-injector.jar");
static JAR_SHA256: LazyLock<String> = LazyLock::new(|| hex::encode(Sha256::digest(JAR)));

/// Put authlib-injector into the game folder if it is missing or differs from the built-in one.
/// verify — always compare checksums (otherwise the size is enough). Returns (path, written?)
pub async fn ensure(verify: bool) -> LResult<(PathBuf, bool)> {
    let dest = paths().authlib;
    if let Ok(meta) = tokio::fs::metadata(&dest).await {
        if meta.len() == JAR.len() as u64 {
            if !verify || net::hash_file(&dest, Algo::Sha256).await.ok().as_deref() == Some(JAR_SHA256.as_str()) {
                return Ok((dest, false));
            }
        }
    }
    if let Some(dir) = dest.parent() {
        tokio::fs::create_dir_all(dir).await?;
    }
    let tmp = PathBuf::from(format!("{}.part", dest.display()));
    tokio::fs::write(&tmp, JAR).await?;
    tokio::fs::rename(&tmp, &dest).await?;
    Ok((dest, true))
}
