fn main() {
    // The interface (../ui) is built into the program: rebuild when it changes
    println!("cargo:rerun-if-changed=../ui");
    println!("cargo:rerun-if-changed=lang.json");
    println!("cargo:rerun-if-changed=tauri.conf.json");
    // The launcher icon (window, taskbar, .exe) — rebuild when it changes
    println!("cargo:rerun-if-changed=icons");
    tauri_build::build()
}
