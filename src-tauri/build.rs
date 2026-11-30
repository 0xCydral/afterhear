fn main() {
    // Listing the app's own commands makes tauri-build generate an allow-<command> permission for
    // each, so the capability file can grant them to the main window and nothing else.
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&[
            "engine_url",
            "engine_status",
            "restart_engine",
            "autostart_get",
            "autostart_set",
        ])),
    )
    .expect("failed to run tauri-build");
}
