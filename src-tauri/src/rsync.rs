use crate::ssh::{self, Entry, Profile};
use russh::ChannelMsg;
use serde::{Deserialize, Serialize};
use std::{
    io::{self, ErrorKind, Read, Write},
    path::{MAIN_SEPARATOR, Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
    process::{Child, Command},
};
use uuid::Uuid;

const RELAY_FLAG: &str = "--controlnow-rsync-relay";
const RELAY_TOKEN: &str = "CONTROLNOW_RSYNC_TOKEN";
type Result<T> = std::result::Result<T, String>;

#[derive(Serialize)]
pub struct LocalDirectory {
    path: String,
    parent: String,
    separator: char,
    entries: Vec<Entry>,
}

pub async fn local_list(path: Option<String>) -> Result<LocalDirectory> {
    let path = match path {
        Some(path) if Path::new(&path).is_absolute() => PathBuf::from(path),
        Some(_) => return Err("Enter an absolute local directory path.".into()),
        None => std::env::home_dir().ok_or("Enter a local directory path.")?,
    };
    let path = tokio::fs::canonicalize(path).await.map_err(ssh::error)?;
    let mut directory = tokio::fs::read_dir(&path).await.map_err(ssh::error)?;
    let mut entries = Vec::new();
    while let Some(entry) = directory.next_entry().await.map_err(ssh::error)? {
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let kind = entry.file_type().await.map_err(ssh::error)?;
        let kind = if kind.is_dir() {
            "directory"
        } else if kind.is_file() {
            "file"
        } else if kind.is_symlink() {
            "symlink"
        } else {
            "other"
        };
        entries.push(Entry { name, kind });
    }
    Ok(LocalDirectory {
        path: path
            .to_str()
            .ok_or("The local directory path is not UTF-8.")?
            .into(),
        parent: path
            .parent()
            .unwrap_or(&path)
            .to_str()
            .ok_or("The parent directory path is not UTF-8.")?
            .into(),
        separator: MAIN_SEPARATOR,
        entries,
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Direction {
    Send,
    Receive,
}

#[derive(Deserialize)]
pub struct CopyRequest {
    direction: Direction,
    source: String,
    destination: String,
    name: String,
}

pub async fn copy(
    profile: &Profile,
    request: CopyRequest,
    progress: impl Fn(u64, u64),
) -> Result<()> {
    let CopyRequest {
        direction,
        source,
        destination,
        name,
    } = request;
    let receiving = matches!(direction, Direction::Receive);
    let (remote, local) = if receiving {
        (&source, &destination)
    } else {
        (&destination, &source)
    };
    let local = Path::new(local);
    if !ssh::safe_path(remote)
        || !local.is_absolute()
        || name.contains(['/', '\0', '\r', '\n'])
        || matches!(name.as_str(), "" | "." | "..")
        || (cfg!(windows) && name.contains(['\\', ':']))
    {
        return Err("Choose a regular file or directory and an absolute destination.".into());
    }
    let session = ssh::connect(profile).await?;
    let sftp = ssh::sftp(&session).await?;
    let (directory, arguments) = if receiving {
        if remote.rsplit('/').next() != Some(name.as_str())
            || !tokio::fs::metadata(local)
                .await
                .map_err(ssh::error)?
                .is_dir()
        {
            return Err("Choose a source entry and a local destination directory.".into());
        }
        let metadata = sftp.symlink_metadata(remote).await.map_err(ssh::error)?;
        if !metadata.is_regular() && !metadata.is_dir() {
            return Err("Select a regular file or directory.".into());
        }
        (local, [format!("controlnow:{remote}"), "./".into()])
    } else {
        let metadata = tokio::fs::symlink_metadata(local)
            .await
            .map_err(ssh::error)?;
        if local.file_name().and_then(|part| part.to_str()) != Some(name.as_str())
            || (!metadata.is_file() && !metadata.is_dir())
        {
            return Err("Select a regular file or directory.".into());
        }
        if !sftp.metadata(remote).await.map_err(ssh::error)?.is_dir() {
            return Err("Choose a destination directory on the server.".into());
        }
        let parent = local
            .parent()
            .ok_or("Select an entry inside a local directory.")?;
        (
            parent,
            [
                format!("./{name}"),
                format!("controlnow:{}/", remote.trim_end_matches('/')),
            ],
        )
    };
    sftp.close().await.ok();

    let relay = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
        .await
        .map_err(ssh::error)?;
    let port = relay.local_addr().map_err(ssh::error)?.port();
    let token = Uuid::new_v4().simple().to_string();
    let executable = std::env::current_exe().map_err(ssh::error)?;
    let executable = executable
        .to_str()
        .ok_or("The ControlNow executable path is not UTF-8.")?;
    // rsync has its own quote parser for the remote-shell command.
    let shell = format!(
        "\"{}\" {RELAY_FLAG} {port}",
        executable.replace('"', "\"\"")
    );
    let mut child = Command::new("rsync")
        .args([
            "-rt",
            "--ignore-existing",
            "--info=progress2",
            "--no-inc-recursive",
            "-s",
            "-e",
            &shell,
            "--",
        ])
        .args(arguments)
        .env("LC_ALL", "C")
        .env(RELAY_TOKEN, &token)
        .current_dir(directory)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| match error.kind() {
            ErrorKind::NotFound => {
                "Install rsync on this device and make it available on PATH.".into()
            }
            _ => ssh::error(error),
        })?;
    tokio::time::timeout(Duration::from_secs(3600), async {
        // Keep the SSH session alive until rsync and the relay have both closed.
        tokio::try_join!(
            relay_to_ssh(relay, &session, &token, receiving),
            collect_rsync(&mut child, progress)
        )?;
        Ok(())
    })
    .await
    .map_err(|_| "The rsync copy timed out.".to_string())?
}

/// Ok(false) when this device or the server lacks rsync, so the caller falls back to SFTP.
pub async fn usable(profile: &Profile, absent: Option<&str>) -> Result<bool> {
    if cfg!(mobile) {
        return Ok(false);
    }
    let local = Command::new("rsync")
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .await;
    if !local.is_ok_and(|status| status.success()) {
        return Ok(false);
    }
    let mut command = "command -v rsync >/dev/null 2>&1 || echo missing".to_string();
    if let Some(path) = absent {
        let path = ssh::quote(path);
        command += &format!("; {{ [ -e {path} ] || [ -L {path} ]; }} && echo exists");
    }
    let session = ssh::connect(profile).await?;
    let output = ssh::exec(&session, command + "; exit 0").await?;
    if output.contains("missing") {
        return Ok(false);
    }
    if output.contains("exists") {
        return Err("Could not complete the upload. The target must not already exist.".into());
    }
    Ok(true)
}

/// Uploads through a private staging copy because rsync needs a local path.
pub async fn upload(
    profile: &Profile,
    path: &str,
    bytes: Vec<u8>,
    progress: impl Fn(u64, u64),
) -> Result<()> {
    let (parent, name) = path.rsplit_once('/').ok_or("Select a file.")?;
    let staging = std::env::temp_dir().join(format!("controlnow-{}", Uuid::new_v4().simple()));
    tokio::fs::create_dir(&staging).await.map_err(ssh::error)?;
    let file = staging.join(name);
    let result = async {
        tokio::fs::write(&file, bytes).await.map_err(ssh::error)?;
        let source = file
            .to_str()
            .ok_or("The staging path is not UTF-8.")?
            .into();
        let request = CopyRequest {
            direction: Direction::Send,
            source,
            destination: if parent.is_empty() { "/" } else { parent }.into(),
            name: name.into(),
        };
        copy(profile, request, progress).await
    }
    .await;
    tokio::fs::remove_dir_all(&staging).await.ok();
    result
}

/// Receives into a hidden staging directory, then claims a free name like the SFTP download.
pub async fn download(
    profile: &Profile,
    path: &str,
    directory: &Path,
    progress: impl Fn(u64, u64),
) -> Result<PathBuf> {
    let name = path.rsplit('/').next().ok_or("Select a file.")?;
    let staging = directory.join(format!(".controlnow-{}", Uuid::new_v4().simple()));
    tokio::fs::create_dir_all(&staging)
        .await
        .map_err(ssh::error)?;
    let result = async {
        let request = CopyRequest {
            direction: Direction::Receive,
            source: path.into(),
            destination: staging
                .to_str()
                .ok_or("The Downloads path is not UTF-8.")?
                .into(),
            name: name.into(),
        };
        copy(profile, request, progress).await?;
        let staged = staging.join(name);
        if !tokio::fs::metadata(&staged)
            .await
            .map_err(ssh::error)?
            .is_file()
        {
            return Err("Select a regular file.".into());
        }
        let (destination, file) =
            ssh::create_download(directory, &ssh::download_name(name)).await?;
        drop(file);
        if let Err(error) = tokio::fs::rename(&staged, &destination).await {
            tokio::fs::remove_file(&destination).await.ok();
            return Err(ssh::error(error));
        }
        Ok(destination)
    }
    .await;
    tokio::fs::remove_dir_all(&staging).await.ok();
    result
}

async fn collect_rsync(child: &mut Child, progress: impl Fn(u64, u64)) -> Result<()> {
    let mut stdout = child
        .stdout
        .take()
        .ok_or("Could not read rsync progress.")?;
    let mut stderr = child.stderr.take().ok_or("Could not read rsync errors.")?;
    let read_progress = async {
        let mut buffer = [0; 4096];
        let mut line = Vec::new();
        let mut previous = 0;
        loop {
            let count = stdout.read(&mut buffer).await.map_err(ssh::error)?;
            if count == 0 {
                break;
            }
            for &byte in &buffer[..count] {
                if matches!(byte, b'\r' | b'\n') {
                    if let Some(percent) = progress_percent(&line) {
                        if percent > previous {
                            previous = percent;
                            progress(percent, 100);
                        }
                    }
                    line.clear();
                } else if line.len() < 256 {
                    line.push(byte);
                }
            }
        }
        Ok::<(), String>(())
    };
    let (status, _, diagnostic) =
        tokio::join!(child.wait(), read_progress, read_diagnostic(&mut stderr));
    if status.map_err(ssh::error)?.success() {
        Ok(())
    } else {
        Err(diagnostic?)
    }
}

async fn read_diagnostic(reader: &mut (impl AsyncRead + Unpin)) -> Result<String> {
    let mut buffer = [0; 4096];
    let mut diagnostic = Vec::new();
    loop {
        let count = reader.read(&mut buffer).await.map_err(ssh::error)?;
        if count == 0 {
            break;
        }
        append_diagnostic(&mut diagnostic, &buffer[..count]);
    }
    Ok(diagnostic_text(&diagnostic))
}

fn append_diagnostic(diagnostic: &mut Vec<u8>, data: &[u8]) {
    let remaining = 8192_usize.saturating_sub(diagnostic.len());
    diagnostic.extend_from_slice(&data[..data.len().min(remaining)]);
}

fn diagnostic_text(diagnostic: &[u8]) -> String {
    let text = String::from_utf8_lossy(diagnostic);
    let text = text.trim();
    if text.is_empty() {
        "The rsync copy failed.".into()
    } else {
        text.into()
    }
}

fn progress_percent(line: &[u8]) -> Option<u64> {
    let line = std::str::from_utf8(line).ok()?;
    let mut words = line.split_whitespace();
    let size = words.next()?;
    if !size.starts_with(|character: char| character.is_ascii_digit())
        || !size
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b',' | b'.'))
    {
        return None;
    }
    words
        .next()?
        .strip_suffix('%')?
        .parse::<u64>()
        .ok()
        .filter(|percent| *percent <= 100)
}

#[derive(Deserialize, Serialize)]
struct RelayRequest {
    token: String,
    arguments: Vec<String>,
}

async fn relay_to_ssh(
    listener: TcpListener,
    session: &russh::client::Handle<ssh::Pin>,
    token: &str,
    receiving: bool,
) -> Result<()> {
    let (reader, request) = tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            let (socket, _) = listener.accept().await.map_err(ssh::error)?;
            let mut reader = BufReader::new(socket);
            let mut line = Vec::new();
            let header = tokio::time::timeout(
                Duration::from_secs(1),
                (&mut reader).take(4096).read_until(b'\n', &mut line),
            )
            .await;
            if let Ok(Ok(_)) = header {
                if let Ok(request) = serde_json::from_slice::<RelayRequest>(&line) {
                    if request.token == token {
                        return Ok::<_, String>((reader, request));
                    }
                }
            }
        }
    })
    .await
    .map_err(|_| "rsync could not connect to the local SSH relay.".to_string())??;
    drop(listener);

    let command = relay_command(&request.arguments, receiving)?;
    let channel = session.channel_open_session().await.map_err(ssh::error)?;
    channel.exec(true, command).await.map_err(ssh::error)?;
    let (mut incoming, outgoing) = channel.split();
    let (mut reader, mut writer) = tokio::io::split(reader);
    let send = async {
        let mut remote = outgoing.make_writer();
        tokio::io::copy(&mut reader, &mut remote)
            .await
            .map_err(ssh::error)?;
        remote.shutdown().await.map_err(ssh::error)
    };
    let receive = async {
        let mut status = None;
        let mut diagnostic = Vec::new();
        while let Some(message) = incoming.wait().await {
            match message {
                ChannelMsg::Data { data } => writer.write_all(&data).await.map_err(ssh::error)?,
                ChannelMsg::ExtendedData { data, .. } => append_diagnostic(&mut diagnostic, &data),
                ChannelMsg::ExitStatus { exit_status } => status = Some(exit_status),
                _ => {}
            }
        }
        writer.shutdown().await.map_err(ssh::error)?;
        if status == Some(0) {
            Ok(())
        } else {
            Err(diagnostic_text(&diagnostic))
        }
    };
    let (_, _) = tokio::try_join!(receive, send)?;
    Ok(())
}

fn relay_command(arguments: &[String], receiving: bool) -> Result<String> {
    let strings = arguments.iter().map(String::as_str).collect::<Vec<_>>();
    let flags = match strings.as_slice() {
        ["controlnow", "rsync", "--server", flags] if !receiving => flags,
        ["controlnow", "rsync", "--server", "--sender", flags] if receiving => flags,
        _ => return Err("rsync sent unexpected SSH relay arguments.".into()),
    };
    let valid = flags.strip_prefix('-').is_some_and(|flags| {
        !flags.is_empty()
            && flags
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'.')
    });
    if !valid {
        return Err("rsync sent invalid SSH relay options.".into());
    }
    let sender = if receiving { " --sender" } else { "" };
    Ok(format!("exec rsync --server{sender} {flags}"))
}

pub fn run_relay() -> Option<i32> {
    let mut arguments = std::env::args().skip(1);
    if arguments.next().as_deref() != Some(RELAY_FLAG) {
        return None;
    }
    let result = (|| -> std::result::Result<(), Box<dyn std::error::Error>> {
        let port = arguments
            .next()
            .ok_or("Missing rsync relay port")?
            .parse::<u16>()?;
        let token = std::env::var(RELAY_TOKEN)?;
        let request = RelayRequest {
            token,
            arguments: arguments.collect(),
        };
        let mut socket = std::net::TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, port))?;
        serde_json::to_writer(&mut socket, &request)?;
        socket.write_all(b"\n")?;
        let mut outgoing = socket.try_clone()?;
        std::thread::spawn(move || {
            io::copy(&mut io::stdin().lock(), &mut outgoing).ok();
            outgoing.shutdown(std::net::Shutdown::Write).ok();
        });
        let mut stdout = io::stdout().lock();
        let mut buffer = [0; 64 * 1024];
        loop {
            let count = socket.read(&mut buffer)?;
            if count == 0 {
                break;
            }
            stdout.write_all(&buffer[..count])?;
            // rsync sends binary negotiation packets that may never contain a newline.
            stdout.flush()?;
        }
        Ok(())
    })();
    match result {
        Ok(()) => Some(0),
        Err(error) => {
            eprintln!("ControlNow rsync relay: {error}");
            Some(1)
        }
    }
}
