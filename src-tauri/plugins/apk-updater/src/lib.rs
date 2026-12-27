//! Downloads a newer signed APK into the app cache and hands it to the Android installer.
//! The `install` command runs in Kotlin (`android/`); on other targets the plugin registers nothing.

use tauri::{
    Runtime,
    plugin::{Builder, TauriPlugin},
};

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("apk-updater")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            _api.register_android_plugin("io.github.alijvhr.controlnow.updater", "ApkUpdaterPlugin")?;
            Ok(())
        })
        .build()
}
