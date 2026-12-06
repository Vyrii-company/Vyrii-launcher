// Vyrii launcher (Rust / Tauri). Hide the console window on Windows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    vyrii_rs::run();
}
