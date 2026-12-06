// Unpacking ZIP archives (.zip, .jar) — for native libraries of old versions and Java 8.

use std::io::{Cursor, Read};
use std::path::Path;

use crate::errors::LResult;

/// Unpack an archive into a folder; filter — which files to take. Returns the unpacked names.
pub fn extract(bytes: &[u8], dest: &Path, filter: &dyn Fn(&str) -> bool) -> LResult<Vec<String>> {
    let mut zip = zip::ZipArchive::new(Cursor::new(bytes))?;
    let mut written = Vec::new();
    for i in 0..zip.len() {
        let mut entry = zip.by_index(i)?;
        let name = entry.name().to_string();
        if name.ends_with('/') || !filter(&name) {
            continue;
        }
        // Protection against "../" in the archive
        let Some(rel) = entry.enclosed_name() else { continue };
        let out = dest.join(rel);
        if let Some(dir) = out.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let mut data = Vec::new();
        entry.read_to_end(&mut data)?;
        std::fs::write(&out, data)?;
        written.push(name);
    }
    Ok(written)
}

/// Read one file from an archive (None — not there)
pub fn read_entry(bytes: &[u8], name: &str) -> Option<Vec<u8>> {
    let mut zip = zip::ZipArchive::new(Cursor::new(bytes)).ok()?;
    let mut entry = zip.by_name(name).ok()?;
    let mut data = Vec::new();
    entry.read_to_end(&mut data).ok()?;
    Some(data)
}
