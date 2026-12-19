//! Native shell for Photoshop Lite.
//!
//! The Rust side is deliberately thin: it registers the dialog and fs
//! plugins, plus one command that lists installed fonts for the Text tool.
//! All image work runs in the WebView on the GPU (WebGL2). File system
//! access is limited by `capabilities/default.json` to paths the user picks
//! in a native dialog (files to import/export, and the asset library folder,
//! whose grant persists across restarts).

/// Lists the font family names installed on this PC, sorted and without
/// duplicates, so the Text tool can offer every font the WebView can draw.
/// Reads DirectWrite's system font collection, which is what the WebView
/// (WebView2) itself resolves CSS font names against.
#[cfg(windows)]
#[tauri::command]
fn list_installed_font_families() -> Vec<String> {
    let system_fonts = dwrote::FontCollection::system();
    let mut family_names: Vec<String> = system_fonts
        .families_iter()
        .filter_map(|family| family.family_name().ok())
        // Names starting with "@" are vertical-writing variants of CJK fonts.
        .filter(|name| !name.is_empty() && !name.starts_with('@'))
        .collect();
    family_names.sort_by_key(|name| name.to_lowercase());
    family_names.dedup();
    family_names
}

/// Other platforms are not supported targets; the Text tool then falls back
/// to its built-in list of common fonts.
#[cfg(not(windows))]
#[tauri::command]
fn list_installed_font_families() -> Vec<String> {
    Vec::new()
}

/// Builds and runs the Tauri application.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        // Re-applies folder grants (the asset library) after a restart.
        // Must be registered after the fs plugin.
        .plugin(tauri_plugin_persisted_scope::init())
        .invoke_handler(tauri::generate_handler![list_installed_font_families])
        .run(tauri::generate_context!())
        .expect("error while running Photoshop Lite");
}
