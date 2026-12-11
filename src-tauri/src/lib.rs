//! Native shell for Photoshop Lite.
//!
//! The Rust side is deliberately thin: it only registers the dialog and fs
//! plugins. All image work runs in the WebView on the GPU (WebGL2). File
//! system access is limited by `capabilities/default.json` to paths the user
//! picks in a native dialog.

/// Builds and runs the Tauri application.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .run(tauri::generate_context!())
        .expect("error while running Photoshop Lite");
}
