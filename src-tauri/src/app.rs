use crate::rsync::{self, CopyRequest, LocalDirectory};
use crate::ssh::{self, FileAction, FileResult, Profile};
use base64::{Engine, engine::general_purpose::STANDARD};
use russh::ChannelMsg;
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, sync::Arc, time::Duration};
use tauri::{AppHandle, Manager, State, ipc::Channel};
use tokio::sync::{Mutex, mpsc};

#[derive(Default)]
struct Terminals(Arc<Mutex<HashMap<String, mpsc::Sender<Input>>>>);

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum Input {
    Text { input: String },
    Binary { input: Vec<u8> },
    Resize { cols: u32, rows: u32 },
}

/// `Closed.lost`: the connection dropped, as opposed to the remote shell ending.
#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum Event {
    Ready,
    Output { data: String },
    Error { message: String },
    Closed { lost: bool },
}

#[derive(Serialize)]
struct TransferProgress {
    completed: u64,
    total: u64,
}

fn report_transfer(progress: &Channel<TransferProgress>) -> impl Fn(u64, u64) + '_ {
    |completed, total| {
        progress.send(TransferProgress { completed, total }).ok();
    }
}

#[tauri::command]
async fn ssh_host_fingerprint(host: String, port: u16) -> Result<String, String> {
    ssh::host_fingerprint(&host, port).await
}

#[tauri::command]
async fn ssh_exec(
    profile: Profile,
    command: String,
    seconds: u64,
    input: Option<String>,
) -> Result<String, String> {
    let session = ssh::connect(&profile).await?;
    tokio::time::timeout(
        Duration::from_secs(seconds.clamp(1, 1800)),
        ssh::exec_with_input(&session, command, input.as_deref()),
    )
    .await
    .map_err(|_| "The remote command timed out.".to_string())?
}

#[tauri::command]
async fn ssh_files(profile: Profile, request: FileAction) -> Result<FileResult, String> {
    tokio::time::timeout(Duration::from_secs(60), ssh::files(&profile, request))
        .await
        .map_err(|_| "The file operation timed out.".to_string())?
}

#[tauri::command]
async fn ssh_file_preview(profile: Profile, path: String) -> Result<tauri::ipc::Response, String> {
    let bytes = tokio::time::timeout(Duration::from_secs(180), ssh::preview_file(&profile, &path))
        .await
        .map_err(|_| "The file preview timed out.".to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
async fn ssh_file_upload(
    profile: Profile,
    path: String,
    data: String,
    progress: Channel<TransferProgress>,
) -> Result<(), String> {
    if data.len() > ssh::MAX_PREVIEW.div_ceil(3) * 4 {
        return Err("File exceeds 100 MiB.".into());
    }
    let bytes = STANDARD.decode(data).map_err(ssh::error)?;
    if !ssh::safe_path(&path) || path == "/" {
        return Err("Enter an absolute file path without dot segments.".into());
    }
    if rsync::usable(&profile, Some(&path)).await? {
        return rsync::upload(&profile, &path, bytes, report_transfer(&progress)).await;
    }
    ssh::upload_file(&profile, &path, bytes, report_transfer(&progress)).await
}

#[tauri::command]
async fn ssh_file_download(
    app: AppHandle,
    profile: Profile,
    path: String,
    progress: Channel<TransferProgress>,
) -> Result<String, String> {
    let directory = app
        .path()
        .download_dir()
        .or_else(|_| {
            if cfg!(mobile) {
                app.path().app_data_dir()
            } else {
                app.path().home_dir()
            }
            .map(|path| path.join("Downloads"))
        })
        .map_err(ssh::error)?;
    if !ssh::safe_path(&path) || path == "/" {
        return Err("Enter an absolute file path without dot segments.".into());
    }
    let destination = if rsync::usable(&profile, None).await? {
        rsync::download(&profile, &path, &directory, report_transfer(&progress)).await?
    } else {
        ssh::download_file(&profile, &path, &directory, report_transfer(&progress)).await?
    };
    Ok(destination.to_string_lossy().into_owned())
}

#[tauri::command]
async fn local_file_list(path: Option<String>) -> Result<LocalDirectory, String> {
    rsync::local_list(path).await
}

#[tauri::command]
async fn ssh_rsync(
    profile: Profile,
    request: CopyRequest,
    progress: Channel<TransferProgress>,
) -> Result<(), String> {
    if cfg!(mobile) {
        return Err("Rsync copies require the desktop app with rsync installed. Use File manager to upload or download files on this device.".into());
    }
    rsync::copy(&profile, request, report_transfer(&progress)).await
}

#[tauri::command]
async fn ssh_start(
    profile: Profile,
    id: String,
    cols: u32,
    rows: u32,
    vm_name: Option<String>,
    container_id: Option<String>,
    tmux_id: Option<String>,
    independent: Option<bool>,
    events: Channel<Event>,
    terminals: State<'_, Terminals>,
) -> Result<(), String> {
    let (tx, rx) = mpsc::channel(64);
    let active = Arc::clone(&terminals.0);
    {
        let mut active = active.lock().await;
        if active.len() >= 4 || active.contains_key(&id) {
            return Err("Close an existing terminal before opening another.".into());
        }
        active.insert(id.clone(), tx);
    }
    tauri::async_runtime::spawn(async move {
        let target = (vm_name, container_id, tmux_id, independent.unwrap_or(false));
        let lost = match terminal(profile, cols, rows, target, &events, rx).await {
            Ok(lost) => lost,
            Err(message) => {
                events.send(Event::Error { message }).ok();
                false
            }
        };
        events.send(Event::Closed { lost }).ok();
        active.lock().await.remove(&id);
    });
    Ok(())
}

async fn terminal(
    profile: Profile,
    cols: u32,
    rows: u32,
    target: (Option<String>, Option<String>, Option<String>, bool),
    events: &Channel<Event>,
    mut input: mpsc::Receiver<Input>,
) -> Result<bool, String> {
    let (vm_name, container_id, tmux_id, independent) = target;
    let (_session, mut channel) = tokio::select! {
        result = tokio::time::timeout(Duration::from_secs(20), ssh::terminal_channel(&profile, cols, rows, vm_name.as_deref(), container_id.as_deref(), tmux_id.as_deref(), independent)) =>
            result.map_err(|_| "The terminal connection timed out.".to_string())??,
        _ = input.recv() => return Ok(false),
    };
    events.send(Event::Ready).map_err(ssh::error)?;
    let mut ended = false;
    loop {
        tokio::select! {
            next = input.recv() => {
                let sent = match next {
                    Some(Input::Text { input }) if input.len() <= 1024 * 1024 =>
                        channel.data(input.as_bytes()).await,
                    Some(Input::Binary { input }) if input.len() <= 1024 * 1024 =>
                        channel.data(input.as_slice()).await,
                    Some(Input::Resize { cols, rows }) =>
                        channel.window_change(cols.clamp(1, 500), rows.clamp(1, 500), 0, 0).await,
                    Some(_) => return Err("Terminal input exceeded 1 MiB.".into()),
                    None => break,
                };
                if sent.is_err() {
                    return Ok(!ended);
                }
            },
            message = channel.wait() => match message {
                Some(ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. }) =>
                    events.send(Event::Output { data: STANDARD.encode(data) }).map_err(ssh::error)?,
                Some(ChannelMsg::Failure) => return Err("The target rejected the terminal request.".into()),
                Some(message) => ended |= ssh::ends_channel(&message),
                None => return Ok(!ended),
            },
        }
    }
    channel.close().await.ok();
    Ok(false)
}

#[tauri::command]
async fn ssh_input(
    id: String,
    input: Input,
    terminals: State<'_, Terminals>,
) -> Result<(), String> {
    let writer = terminals
        .0
        .lock()
        .await
        .get(&id)
        .cloned()
        .ok_or("The terminal is closed.")?;
    writer.try_send(input).map_err(ssh::error)
}

#[tauri::command]
async fn ssh_close(id: String, terminals: State<'_, Terminals>) -> Result<(), String> {
    terminals.0.lock().await.remove(&id);
    Ok(())
}

#[tauri::command]
fn native_update_platform() -> Option<&'static str> {
    if cfg!(all(target_os = "android", target_arch = "aarch64")) {
        Some("android")
    } else if cfg!(all(target_os = "windows", target_arch = "x86_64")) {
        Some("windows")
    } else if cfg!(all(target_os = "linux", target_arch = "x86_64"))
        && std::env::var_os("APPIMAGE").is_some()
    {
        Some("linux")
    } else {
        None
    }
}

/// The Tauri updater exits into the NSIS installer before it can delete its download,
/// so each update leaves `%TEMP%\ControlNow-<version>-updater-*` behind.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn is_update_leftover(name: &str) -> bool {
    name.get(..11)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("ControlNow-"))
        && name.contains("-updater-")
}

#[cfg(target_os = "windows")]
fn remove_update_leftovers() {
    let Ok(entries) = std::fs::read_dir(std::env::temp_dir()) else {
        return;
    };
    for entry in entries.flatten() {
        if entry.file_name().to_str().is_some_and(is_update_leftover) {
            // A still-running installer keeps its file locked; the next launch retries.
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        );
    #[cfg(any(target_os = "linux", target_os = "windows"))]
    let builder = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init());
    #[cfg(target_os = "android")]
    let builder = builder
        .plugin(tauri_plugin_biometric::init())
        .plugin(tauri_plugin_apk_updater::init());
    #[cfg(target_os = "windows")]
    remove_update_leftovers();

    builder
        .manage(Terminals::default())
        .invoke_handler(tauri::generate_handler![
            ssh_host_fingerprint,
            ssh_exec,
            ssh_files,
            ssh_file_preview,
            ssh_file_upload,
            ssh_file_download,
            local_file_list,
            ssh_rsync,
            ssh_start,
            ssh_input,
            ssh_close,
            native_update_platform
        ])
        .run(tauri::generate_context!())
        .expect("Could not start ControlNow");
}

#[cfg(test)]
mod tests {
    use super::is_update_leftover;

    #[test]
    fn matches_only_controlnow_updater_dirs() {
        assert!(is_update_leftover("ControlNow-1.32.0-updater-a1B2c3"));
        assert!(is_update_leftover("controlnow-1.32.0-updater-x"));
        assert!(!is_update_leftover("ControlNow upgrade 123"));
        assert!(!is_update_leftover("Other-1.0.0-updater-x"));
        assert!(!is_update_leftover("ControlNow"));
    }
}
