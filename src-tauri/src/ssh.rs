#![cfg_attr(not(feature = "app"), allow(dead_code))]

use russh::keys::agent::client::AgentClient;
use russh::{Channel, ChannelMsg, Preferred, cipher, client, kex, keys, mac};
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::{FileAttributes, OpenFlags};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    io::ErrorKind,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::oneshot;
use uuid::Uuid;

const MAX_FILE: usize = 5 * 1024 * 1024;
pub const MAX_PREVIEW: usize = 100 * 1024 * 1024;
const MAX_OUTPUT: usize = 1024 * 1024;
type Result<T> = std::result::Result<T, String>;

#[derive(Deserialize)]
pub struct Profile {
    pub id: String,
    host: String,
    port: u16,
    username: String,
    #[serde(default)]
    fingerprint: String,
    auth: String,
    #[serde(default)]
    secret: String,
    passphrase: Option<String>,
    #[serde(default)]
    pub persistent: bool,
}

pub struct Pin {
    fingerprint: String,
    observed: Option<oneshot::Sender<String>>,
}

impl client::Handler for Pin {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        key: &keys::PublicKeyOrCertificate,
    ) -> std::result::Result<bool, Self::Error> {
        let keys::PublicKeyOrCertificate::PublicKey { key, .. } = key else {
            return Ok(false);
        };
        let fingerprint = key.fingerprint(keys::HashAlg::Sha256).to_string();
        if let Some(observed) = self.observed.take() {
            let _ = observed.send(fingerprint);
            return Ok(false);
        }
        Ok(fingerprint == self.fingerprint)
    }
}

pub fn error(value: impl std::fmt::Display) -> String {
    value.to_string()
}

fn config() -> Arc<client::Config> {
    let mut preferred = Preferred::default();
    preferred.kex.to_mut().extend([
        kex::MLKEM768NISTP256_SHA256,
        kex::MLKEM1024NISTP384_SHA384,
        kex::ECDH_SHA2_NISTP256,
        kex::ECDH_SHA2_NISTP384,
        kex::ECDH_SHA2_NISTP521,
    ]);
    preferred.cipher.to_mut().push(cipher::AES_128_GCM);
    // Preserve the SHA-1 MAC fallbacks available to existing profiles.
    preferred
        .mac
        .to_mut()
        .extend([mac::HMAC_SHA1_ETM, mac::HMAC_SHA1]);
    Arc::new(client::Config {
        preferred,
        // Detect a silently dropped connection within a minute.
        keepalive_interval: Some(Duration::from_secs(10)),
        keepalive_max: 3,
        ..Default::default()
    })
}

pub async fn host_fingerprint(host: &str, port: u16) -> Result<String> {
    if host.is_empty() || port == 0 {
        return Err("Check the host and SSH port.".into());
    }
    let (observed, mut fingerprint) = oneshot::channel();
    let connection = tokio::time::timeout(
        Duration::from_secs(12),
        client::connect(
            config(),
            (host, port),
            Pin {
                fingerprint: String::new(),
                observed: Some(observed),
            },
        ),
    )
    .await
    .map_err(|_| "SSH connection timed out.".to_string())?;
    fingerprint.try_recv().map_err(|_| match connection {
        Err(err @ russh::Error::NoCommonAlgo { .. }) => {
            format!("Could not negotiate SSH algorithms with the server. ({err})")
        }
        Err(err) => format!("Could not read the SSH host key. ({err})"),
        Ok(_) => "The SSH server did not provide a host key.".into(),
    })
}

pub async fn connect(profile: &Profile) -> Result<client::Handle<Pin>> {
    if profile.host.is_empty() || profile.username.is_empty() || profile.port == 0 {
        return Err("Check the host, username, and SSH port.".into());
    }
    if !profile.fingerprint.starts_with("SHA256:") {
        return Err("Approve the SSH host fingerprint before connecting.".into());
    }
    tokio::time::timeout(Duration::from_secs(12), async {
        let mut session = client::connect(
            config(),
            (profile.host.as_str(), profile.port),
            Pin {
                fingerprint: profile.fingerprint.clone(),
                observed: None,
            },
        )
        .await
        .map_err(|err| match err {
            russh::Error::UnknownKey => {
                "The SSH host key differs from the trusted fingerprint. Verify the new key before updating the server profile.".into()
            }
            _ => format!("SSH connection failed. ({err})"),
        })?;
        if profile.auth == "key" && profile.secret.trim().is_empty() {
            authenticate_local(
                &mut session,
                &profile.username,
                std::env::home_dir().as_deref(),
            )
            .await?;
            return Ok(session);
        }
        let result = match profile.auth.as_str() {
            "password" => {
                session
                    .authenticate_password(&profile.username, &profile.secret)
                    .await
            }
            "key" => {
                let private =
                    keys::decode_secret_key(&profile.secret, profile.passphrase.as_deref())
                        .map_err(|_| "The private key or passphrase is invalid.".to_string())?;
                let algorithm = session
                    .best_supported_rsa_hash()
                    .await
                    .map_err(error)?
                    .flatten();
                session
                    .authenticate_publickey(
                        &profile.username,
                        keys::PrivateKeyWithHashAlg::new(Arc::new(private), algorithm),
                    )
                    .await
            }
            _ => return Err("Choose password or private-key authentication.".into()),
        }
        .map_err(error)?;
        if !result.success() {
            return Err("The SSH target rejected the credential.".into());
        }
        Ok(session)
    })
    .await
    .map_err(|_| "SSH connection timed out.".to_string())?
}

async fn authenticate_local(
    session: &mut client::Handle<Pin>,
    username: &str,
    home: Option<&Path>,
) -> Result<()> {
    let algorithm = session
        .best_supported_rsa_hash()
        .await
        .map_err(error)?
        .flatten();
    #[cfg(unix)]
    let agent = AgentClient::connect_env();
    #[cfg(windows)]
    let agent = AgentClient::connect_named_pipe(r"\\.\pipe\openssh-ssh-agent");
    let mut usable_key = false;
    if let Ok(Ok(mut agent)) = tokio::time::timeout(Duration::from_secs(1), agent).await {
        if let Ok(Ok(identities)) =
            tokio::time::timeout(Duration::from_secs(1), agent.request_identities()).await
        {
            for identity in identities {
                usable_key = true;
                if session
                    .authenticate_publickey_with(
                        username,
                        identity.public_key().into_owned(),
                        algorithm,
                        &mut agent,
                    )
                    .await
                    .is_ok_and(|result| result.success())
                {
                    return Ok(());
                }
            }
        }
    }
    if let Some(home) = home {
        let ssh = home.join(".ssh");
        for name in ["id_ed25519", "id_ecdsa", "id_rsa", "id_dsa"] {
            let Ok(data) = tokio::fs::read_to_string(ssh.join(name)).await else {
                continue;
            };
            let Ok(private) = keys::decode_secret_key(&data, None) else {
                continue;
            };
            usable_key = true;
            if session
                .authenticate_publickey(
                    username,
                    keys::PrivateKeyWithHashAlg::new(Arc::new(private), algorithm),
                )
                .await
                .map_err(error)?
                .success()
            {
                return Ok(());
            }
        }
    }
    Err(if usable_key {
        "The SSH target rejected the local SSH keys."
    } else {
        "No usable local SSH key was found. Load a key into your SSH agent or add a private key to this profile."
    }.into())
}

pub async fn exec(session: &client::Handle<Pin>, command: String) -> Result<String> {
    exec_with_input(session, command, None).await
}

pub async fn exec_with_input(
    session: &client::Handle<Pin>,
    command: String,
    input: Option<&str>,
) -> Result<String> {
    let mut channel = session.channel_open_session().await.map_err(error)?;
    channel.exec(true, command).await.map_err(error)?;
    if let Some(input) = input {
        channel.data(input.as_bytes()).await.map_err(error)?;
    }
    channel.eof().await.map_err(error)?;
    let mut output = Vec::new();
    let mut status = None;
    while let Some(message) = channel.wait().await {
        match message {
            ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. } => {
                if output.len() + data.len() > MAX_OUTPUT {
                    channel.close().await.ok();
                    return Err("Remote output exceeded 1 MiB.".into());
                }
                output.extend_from_slice(&data);
            }
            ChannelMsg::ExitStatus { exit_status } => status = Some(exit_status),
            _ => {}
        }
    }
    let text = String::from_utf8_lossy(&output).trim_end().to_string();
    if status == Some(0) {
        return Ok(text);
    }
    if text.is_empty() {
        return Err("The remote command failed.".into());
    }
    Err(text)
}

pub async fn sftp(session: &client::Handle<Pin>) -> Result<SftpSession> {
    let channel = session.channel_open_session().await.map_err(error)?;
    channel
        .request_subsystem(true, "sftp")
        .await
        .map_err(error)?;
    SftpSession::new(channel.into_stream()).await.map_err(error)
}

#[derive(Serialize)]
pub struct Entry {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: &'static str,
}

#[derive(Serialize)]
#[serde(untagged)]
pub enum FileResult {
    Directory {
        path: String,
        entries: Vec<Entry>,
    },
    Read {
        path: String,
        content: String,
        hash: String,
    },
    Saved {
        path: String,
        hash: String,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileAction {
    action: String,
    path: String,
    content: Option<String>,
    expected_hash: Option<String>,
}

pub fn safe_path(value: &str) -> bool {
    value.starts_with('/')
        && value.len() <= 4096
        && !value.contains(['\0', '\n', '\r'])
        && (value == "/"
            || value[1..]
                .split('/')
                .all(|part| !matches!(part, "" | "." | "..")))
}

pub fn quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn hash(data: &[u8]) -> String {
    format!("{:x}", Sha256::digest(data))
}

async fn regular_file(sftp: &SftpSession, path: &str, limit: usize) -> Result<u64> {
    let attrs = sftp.symlink_metadata(path).await.map_err(error)?;
    if !attrs.is_regular() {
        return Err("Select a regular file.".into());
    }
    let size = attrs.size.unwrap_or(0);
    if size > limit as u64 {
        return Err(format!("File exceeds {} MiB.", limit / (1024 * 1024)));
    }
    Ok(size)
}

async fn read_file(sftp: &SftpSession, path: &str, limit: usize) -> Result<Vec<u8>> {
    regular_file(sftp, path, limit).await?;
    let file = sftp.open(path).await.map_err(error)?;
    let mut bytes = Vec::new();
    file.take((limit + 1) as u64)
        .read_to_end(&mut bytes)
        .await
        .map_err(error)?;
    if bytes.len() > limit {
        return Err(format!("File exceeds {} MiB.", limit / (1024 * 1024)));
    }
    Ok(bytes)
}

pub async fn preview_file(profile: &Profile, path: &str) -> Result<Vec<u8>> {
    if !safe_path(path) {
        return Err("Enter an absolute file path without dot segments.".into());
    }
    let session = connect(profile).await?;
    let sftp = sftp(&session).await?;
    read_file(&sftp, path, MAX_PREVIEW).await
}

pub async fn download_file(
    profile: &Profile,
    path: &str,
    directory: &Path,
    progress: impl Fn(u64, u64),
) -> Result<PathBuf> {
    if !safe_path(path) || path == "/" {
        return Err("Enter an absolute file path without dot segments.".into());
    }
    let name = download_name(path.rsplit('/').next().ok_or("Select a file.")?);
    let session = connect(profile).await?;
    let sftp = sftp(&session).await?;
    let size = regular_file(&sftp, path, usize::MAX).await?;
    let mut remote = sftp.open(path).await.map_err(error)?.take(size);
    tokio::fs::create_dir_all(directory).await.map_err(error)?;
    let (destination, mut local) = create_download(directory, &name).await?;
    let result = tokio::time::timeout(Duration::from_secs(3600), async {
        let mut buffer = vec![0; 256 * 1024];
        let mut completed = 0;
        let mut reported = 0;
        loop {
            let count = remote.read(&mut buffer).await.map_err(error)?;
            if count == 0 {
                break;
            }
            local.write_all(&buffer[..count]).await.map_err(error)?;
            completed += count as u64;
            if completed - reported >= buffer.len() as u64 {
                reported = completed;
                progress(completed, size);
            }
        }
        if completed != size {
            return Err("The remote file was truncated during the download.".into());
        }
        local.sync_all().await.map_err(error)?;
        progress(completed, size);
        Ok(())
    })
    .await
    .map_err(|_| "The download timed out.".to_string())
    .and_then(|result| result);
    drop(local);
    if let Err(error) = result {
        tokio::fs::remove_file(&destination).await.ok();
        return Err(error);
    }
    Ok(destination)
}

pub(crate) fn download_name(name: &str) -> String {
    if !cfg!(windows) {
        return name.into();
    }
    let name = name.trim_matches([' ', '.']);
    let mut name: String = name
        .chars()
        .map(|character| {
            if character.is_control() || "<>:\"/\\|?*".contains(character) {
                '_'
            } else {
                character
            }
        })
        .collect();
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    if stem.is_empty()
        || matches!(
            stem.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
        )
        || ["COM", "LPT"].iter().any(|prefix| {
            stem.strip_prefix(prefix).is_some_and(|suffix| {
                matches!(
                    suffix,
                    "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                )
            })
        })
    {
        name.insert(0, '_');
    }
    name
}

pub(crate) async fn create_download(
    directory: &Path,
    name: &str,
) -> Result<(PathBuf, tokio::fs::File)> {
    let path = Path::new(name);
    let stem = path
        .file_stem()
        .and_then(|part| part.to_str())
        .unwrap_or(name);
    let extension = path
        .extension()
        .and_then(|part| part.to_str())
        .map_or(String::new(), |part| format!(".{part}"));
    let mut options = tokio::fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    options.mode(0o600);
    for index in 0..1000 {
        let destination = directory.join(if index == 0 {
            name.into()
        } else {
            format!("{stem} ({index}){extension}")
        });
        match options.open(&destination).await {
            Ok(file) => return Ok((destination, file)),
            Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
            Err(err) => return Err(error(err)),
        }
    }
    Err("Too many files with this name in Downloads.".into())
}

pub async fn upload_file(
    profile: &Profile,
    path: &str,
    bytes: Vec<u8>,
    progress: impl Fn(u64, u64),
) -> Result<()> {
    if !safe_path(path) || path == "/" {
        return Err("Enter an absolute file path without dot segments.".into());
    }
    if bytes.len() > MAX_PREVIEW {
        return Err("File exceeds 100 MiB.".into());
    }
    let session = connect(profile).await?;
    let sftp = sftp(&session).await?;
    let (parent, _) = path.rsplit_once('/').ok_or("Select a file.")?;
    let temporary = format!("{parent}/.controlnow-{}", Uuid::new_v4());
    let mut file = sftp
        .open_with_flags_and_attributes(
            &temporary,
            OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE,
            FileAttributes {
                permissions: Some(0o600),
                ..Default::default()
            },
        )
        .await
        .map_err(error)?;
    let write = tokio::time::timeout(Duration::from_secs(300), async {
        let mut written = 0;
        for chunk in bytes.chunks(256 * 1024) {
            file.write_all(chunk).await.map_err(error)?;
            written += chunk.len();
            progress(written as u64, bytes.len() as u64);
        }
        file.shutdown().await.map_err(error)
    })
    .await
    .map_err(|_| "The upload timed out.".to_string())
    .and_then(|result| result);
    let result = match write {
        Ok(()) => sftp.rename(&temporary, path).await.map_err(|err| {
            format!("Could not complete the upload. The target must not already exist. ({err})")
        }),
        Err(error) => {
            file.shutdown().await.ok();
            Err(error)
        }
    };
    if result.is_err() {
        sftp.remove_file(&temporary).await.ok();
    }
    result
}

pub async fn files(profile: &Profile, request: FileAction) -> Result<FileResult> {
    let FileAction {
        action,
        path,
        content,
        expected_hash,
    } = request;
    if !safe_path(&path) {
        return Err("Enter an absolute file path without dot segments.".into());
    }
    let session = connect(profile).await?;
    let sftp = sftp(&session).await?;
    if action == "files.list" {
        let entries = sftp
            .read_dir(&path)
            .await
            .map_err(error)?
            .filter_map(|item| {
                let name = item.file_name();
                if matches!(name.as_str(), "." | "..") {
                    return None;
                }
                let file_type = item.file_type();
                let kind = if file_type.is_dir() {
                    "directory"
                } else if file_type.is_file() {
                    "file"
                } else if file_type.is_symlink() {
                    "symlink"
                } else {
                    "other"
                };
                Some(Entry { name, kind })
            })
            .collect();
        return Ok(FileResult::Directory { path, entries });
    }
    if action == "files.create" {
        let mut file = sftp
            .open_with_flags_and_attributes(
                &path,
                OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE,
                FileAttributes {
                    permissions: Some(0o600),
                    ..Default::default()
                },
            )
            .await
            .map_err(error)?;
        if let Err(create_error) = file.shutdown().await.map_err(error) {
            sftp.remove_file(&path).await.ok();
            return Err(create_error);
        }
        let hash = hash(&[]);
        return Ok(FileResult::Read {
            path,
            content: String::new(),
            hash,
        });
    }
    if action == "files.read" {
        let bytes = read_file(&sftp, &path, MAX_FILE).await?;
        let hash = hash(&bytes);
        let content = String::from_utf8(bytes)
            .map_err(|_| "Only UTF-8 text files can be edited.".to_string())?;
        if content.contains('\0') {
            return Err("Only UTF-8 text files can be edited.".into());
        }
        return Ok(FileResult::Read {
            path,
            content,
            hash,
        });
    }
    if action != "files.write" {
        return Err("Invalid file action.".into());
    }
    regular_file(&sftp, &path, MAX_FILE).await?;
    let content = content
        .filter(|text| text.len() <= MAX_FILE && !text.contains('\0'))
        .ok_or("Enter UTF-8 text of at most 5 MiB.")?;
    let expected_hash = expected_hash
        .filter(|hash| hash.len() == 64 && hash.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .ok_or("Open the file again before saving.")?;
    let (parent, _) = path.rsplit_once('/').ok_or("Select a file.")?;
    let directory = if parent.is_empty() { "/" } else { parent };
    // Remote paths always use the SSH target's POSIX path syntax.
    let temp = format!(
        "{}/.controlnow-{}",
        directory.trim_end_matches('/'),
        Uuid::new_v4()
    );
    let mut file = sftp
        .open_with_flags_and_attributes(
            &temp,
            OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE,
            FileAttributes {
                permissions: Some(0o600),
                ..Default::default()
            },
        )
        .await
        .map_err(error)?;

    let result = async {
        file.write_all(content.as_bytes()).await.map_err(error)?;
        file.shutdown().await.map_err(error)?;
        let command = format!(
            "set -eu; target={target}; temp={temp}; exec 9<{directory}; flock -x 9; \
             [ -f \"$target\" ] && [ ! -L \"$target\" ]; current=$(sha256sum < \"$target\"); \
             current=${{current%% *}}; [ \"$current\" = {hash} ] || {{ echo 'File changed since it was read' >&2; exit 43; }}; \
             chown --reference=\"$target\" \"$temp\"; chmod --reference=\"$target\" \"$temp\"; mv -fT -- \"$temp\" \"$target\"",
            target = quote(&path), temp = quote(&temp), directory = quote(directory), hash = quote(&expected_hash)
        );
        exec(&session, command).await
    }.await;
    if let Err(error) = result {
        file.shutdown().await.ok();
        sftp.remove_file(&temp).await.ok();
        return Err(error);
    }
    Ok(FileResult::Saved {
        path,
        hash: hash(content.as_bytes()),
    })
}

/// A channel that stops without one of these messages lost its connection.
pub fn ends_channel(message: &ChannelMsg) -> bool {
    matches!(
        message,
        ChannelMsg::Eof
            | ChannelMsg::Close
            | ChannelMsg::ExitStatus { .. }
            | ChannelMsg::ExitSignal { .. }
    )
}

pub async fn terminal_channel(
    profile: &Profile,
    cols: u32,
    rows: u32,
    vm_name: Option<&str>,
    container_id: Option<&str>,
    tmux_id: Option<&str>,
    independent: bool,
) -> Result<(client::Handle<Pin>, Channel<client::Msg>)> {
    if let Some(id) = tmux_id {
        if vm_name.is_some()
            || container_id.is_some()
            || !id.strip_prefix('$').is_some_and(|number| {
                (1..=10).contains(&number.len()) && number.bytes().all(|byte| byte.is_ascii_digit())
            })
        {
            return Err("Invalid tmux session ID.".into());
        }
    }
    if let Some(id) = container_id {
        if vm_name.is_some()
            || !(12..=64).contains(&id.len())
            || !id
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        {
            return Err("Invalid container ID.".into());
        }
    }
    if let Some(name) = vm_name {
        if name.is_empty()
            || name.len() > 128
            || !name.as_bytes()[0].is_ascii_alphanumeric()
            || !name
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"_.-".contains(&byte))
        {
            return Err("Invalid virtual machine name.".into());
        }
    }
    let session = connect(profile).await?;
    let channel = session.channel_open_session().await.map_err(error)?;
    channel
        .request_pty(
            false,
            "xterm-256color",
            cols.clamp(1, 500),
            rows.clamp(1, 500),
            0,
            0,
            &[(russh::Pty::IUTF8, 1)],
        )
        .await
        .map_err(error)?;
    if let Some(name) = vm_name {
        channel
            .exec(true, format!("virsh console -- {}", quote(name)))
            .await
            .map_err(error)?;
    } else if let Some(id) = container_id {
        let id = quote(id);
        channel
            .exec(true, format!("if docker exec -- {id} bash -c ':' >/dev/null 2>&1; then shell=bash; else shell=sh; fi; exec docker exec -it -e TERM=xterm-256color -e COLORTERM=truecolor -- {id} \"$shell\""))
            .await
            .map_err(error)?;
    } else if let Some(id) = tmux_id {
        channel
            .exec(
                true,
                // Mouse mode lets wheel and touch scrolling enter tmux copy mode.
                format!("exec tmux -u attach-session -t {id} \\; set-option -t {id} mouse on", id = quote(id)),
            )
            .await
            .map_err(error)?;
    } else if profile.persistent && !independent {
        let id = Uuid::parse_str(&profile.id).map_err(|_| "Invalid profile ID.")?;
        channel
            .exec(true, format!("tmux new-session -A -s controlnow-{id} \\; set-option mouse on"))
            .await
            .map_err(error)?;
    } else {
        channel.request_shell(true).await.map_err(error)?;
    }
    Ok((session, channel))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_paths_and_shell_arguments() {
        assert!(safe_path("/etc/nginx/my host.conf"));
        assert!(!safe_path("/etc/nginx/../test"));
        assert!(!safe_path("/a//b"));
        assert_eq!(quote("/srv/a'b"), "'/srv/a'\\''b'");
    }
    struct Fixture(keys::PublicKey);

    impl russh::server::Handler for Fixture {
        type Error = russh::Error;

        async fn auth_password(
            &mut self,
            username: &str,
            password: &str,
        ) -> std::result::Result<russh::server::Auth, Self::Error> {
            assert_eq!((username, password), ("operator", "fixture-password"));
            Ok(russh::server::Auth::Accept)
        }

        async fn auth_publickey(
            &mut self,
            username: &str,
            key: russh::server::VerifiedPublicKey<'_>,
        ) -> std::result::Result<russh::server::Auth, Self::Error> {
            assert_eq!(username, "operator");
            Ok(if key.public_key == &self.0 {
                russh::server::Auth::Accept
            } else {
                russh::server::Auth::reject()
            })
        }

        async fn channel_open_session(
            &mut self,
            _: Channel<russh::server::Msg>,
            reply: russh::server::ChannelOpenHandle,
            _: &mut russh::server::Session,
        ) -> std::result::Result<(), Self::Error> {
            reply.accept().await;
            Ok(())
        }

        async fn exec_request(
            &mut self,
            channel: russh::ChannelId,
            command: &[u8],
            session: &mut russh::server::Session,
        ) -> std::result::Result<(), Self::Error> {
            session.channel_success(channel)?;
            if command == b"read fixture input" {
                return Ok(());
            }
            assert_eq!(command, b"docker ps");
            session.data(channel, &b"fixture container\n"[..])?;
            session.exit_status_request(channel, 0)?;
            session.eof(channel)?;
            session.close(channel)
        }

        async fn data(
            &mut self,
            channel: russh::ChannelId,
            data: &[u8],
            session: &mut russh::server::Session,
        ) -> std::result::Result<(), Self::Error> {
            if data == b"drop connection" {
                return Err(russh::Error::Disconnect);
            }
            assert_eq!(data, b"fixture input\n");
            session.data(channel, &b"input received\n"[..])?;
            session.exit_status_request(channel, 0)?;
            session.eof(channel)?;
            session.close(channel)
        }
    }

    #[tokio::test]
    async fn direct_ssh_without_sync_and_with_host_key_pinning() {
        for exchange in [
            kex::CURVE25519,
            kex::MLKEM768X25519_SHA256,
            kex::SNTRUP761X25519_SHA512,
            kex::SNTRUP761X25519_SHA512_OPENSSH,
            kex::MLKEM768NISTP256_SHA256,
            kex::MLKEM1024NISTP384_SHA384,
            kex::ECDH_SHA2_NISTP256,
        ] {
            verify_direct_ssh(exchange, keys::Algorithm::Ed25519).await;
        }
        verify_direct_ssh(kex::MLKEM768X25519_SHA256, keys::Algorithm::MlDsa44Ed25519).await;
    }

    async fn verify_direct_ssh(exchange: kex::Name, host_algorithm: keys::Algorithm) {
        let key = keys::PrivateKey::random(&mut keys::key::safe_rng(), host_algorithm).unwrap();
        let identity =
            keys::PrivateKey::random(&mut keys::key::safe_rng(), keys::Algorithm::Ed25519).unwrap();
        let authorized = identity.public_key().clone();
        let fingerprint = key.fingerprint(keys::HashAlg::Sha256).to_string();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let port = listener.local_addr().unwrap().port();
        let server_config = Arc::new(russh::server::Config {
            keys: vec![key],
            preferred: Preferred {
                kex: vec![exchange, kex::EXTENSION_OPENSSH_STRICT_KEX_AS_SERVER].into(),
                cipher: vec![cipher::AES_128_GCM].into(),
                ..Preferred::default()
            },
            ..Default::default()
        });
        let fixture = tokio::spawn(async move {
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                let config = server_config.clone();
                let authorized = authorized.clone();
                tokio::spawn(async move {
                    if let Ok(session) =
                        russh::server::run_stream(config, stream, Fixture(authorized)).await
                    {
                        session.await.ok();
                    }
                });
            }
        });
        let mut profile = Profile {
            id: Uuid::new_v4().to_string(),
            host: "127.0.0.1".to_string(),
            port,
            username: "operator".to_string(),
            fingerprint: String::new(),
            auth: "password".to_string(),
            secret: "fixture-password".to_string(),
            passphrase: None,
            persistent: false,
        };
        assert!(connect(&profile).await.is_err());
        let observed = host_fingerprint(&profile.host, port).await.unwrap();
        assert_eq!(observed, fingerprint);
        profile.fingerprint = observed;
        let session = connect(&profile).await.unwrap();
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            exec(&session, "docker ps".to_string()),
        )
        .await
        .unwrap();
        assert_eq!(result.unwrap(), "fixture container");
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            exec_with_input(&session, "read fixture input".to_string(), Some("fixture input\n")),
        )
        .await
        .unwrap();
        assert_eq!(result.unwrap(), "input received");
        for (input, ends) in [("fixture input\n", true), ("drop connection", false)] {
            let (_session, mut channel) =
                terminal_channel(&profile, 80, 24, None, None, None, false)
                    .await
                    .unwrap();
            channel.data(input.as_bytes()).await.unwrap();
            let ended = tokio::time::timeout(Duration::from_secs(5), async {
                let mut ended = false;
                while let Some(message) = channel.wait().await {
                    ended |= ends_channel(&message);
                }
                ended
            })
            .await
            .unwrap();
            assert_eq!(ended, ends, "{input}");
        }

        let home = std::env::temp_dir().join(Uuid::new_v4().to_string());
        std::fs::create_dir_all(home.join(".ssh")).unwrap();
        std::fs::write(
            home.join(".ssh/id_ed25519"),
            identity
                .to_openssh(keys::ssh_key::LineEnding::LF)
                .unwrap()
                .as_bytes(),
        )
        .unwrap();
        let mut session = client::connect(
            config(),
            (profile.host.as_str(), port),
            Pin {
                fingerprint: profile.fingerprint.clone(),
                observed: None,
            },
        )
        .await
        .unwrap();
        let result = authenticate_local(&mut session, &profile.username, Some(&home)).await;
        std::fs::remove_dir_all(home).unwrap();
        result.unwrap();

        profile.fingerprint = format!("SHA256:{}", "A".repeat(43));
        assert!(
            connect(&profile)
                .await
                .err()
                .unwrap()
                .contains("differs from the trusted fingerprint")
        );
        fixture.abort();
    }
}
