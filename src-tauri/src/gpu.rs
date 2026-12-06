// Choosing the graphics card for the game (useful on laptops with two GPUs).
//
// Windows: write the setting into the same registry key as "Settings → Display → Graphics"
//   (HKEY_CURRENT_USER\Software\Microsoft\DirectX\UserGpuPreferences) — only for our game's Java.
//   It's a per-user setting, no admin rights needed.
// Linux: enable the discrete GPU with environment variables (PRIME).

use std::path::Path;

/// Apply the GPU choice. Returns extra environment variables for the game.
#[cfg(windows)]
pub fn apply(java_path: &Path, pref: &str) -> Vec<(String, String)> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    // 0 = Windows decides, 1 = power saving (integrated), 2 = performance (discrete)
    let value = match pref {
        "high" => 2,
        "low" => 1,
        _ => 0,
    };
    let path = java_path.display().to_string();
    let data = format!("GpuPreference={value};");
    let _ = std::process::Command::new("reg")
        .args([
            "add",
            r"HKCU\Software\Microsoft\DirectX\UserGpuPreferences",
            "/v",
            path.as_str(),
            "/t",
            "REG_SZ",
            "/d",
            data.as_str(),
            "/f",
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .status(); // if it fails — no problem, the game just starts as usual
    vec![]
}

#[cfg(not(windows))]
pub fn apply(_java_path: &Path, pref: &str) -> Vec<(String, String)> {
    if cfg!(target_os = "linux") && pref == "high" {
        return vec![("DRI_PRIME".into(), "1".into()), ("__NV_PRIME_RENDER_OFFLOAD".into(), "1".into())];
    }
    vec![]
}
