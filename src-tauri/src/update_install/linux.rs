//! No install engine off macOS: `download` and `install` refuse and print the apt
//! commands, so the frontend routes the button to its modal. Checks live in `crate::toolkit`.

use tauri::AppHandle;

#[tauri::command]
pub fn download_update(_app: AppHandle, _channel: String) -> Result<(), String> {
    tracing::warn!(target: "update_install", "download requested on unsupported platform");
    Err("UnsupportedPlatform".to_string())
}

#[tauri::command]
pub fn install_update(_app: AppHandle) -> Result<(), String> {
    tracing::warn!(target: "update_install", "install requested on unsupported platform");
    Err("UnsupportedPlatform".to_string())
}

pub fn install_on_exit(_app: &AppHandle) {}
