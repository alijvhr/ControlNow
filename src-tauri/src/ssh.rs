#![cfg_attr(not(feature = "app"), allow(dead_code))]

use russh::{Channel, ChannelMsg, client, keys};
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::{FileAttributes, OpenFlags};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{sync::Arc, time::Duration};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use uuid::Uuid;

const MAX_FILE: usize = 1024 * 1024;
const MAX_OUTPUT: usize = 1024 * 1024;
type Result<T> = std::result::Result<T, String>;

#[derive(Deserialize)]
pub struct Profile {
    pub id: String,
    host: String,
    port: u16,
    username: String,
    fingerprint: String,
    auth: String,
    secret: String,
    passphrase: Option<String>,
    #[serde(default)]
    pub persistent: bool,
}

pub struct Pin(String);
impl client::Handler for Pin {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        key: &keys::PublicKey,
    ) -> std::result::Result<bool, Self::Error> {
        Ok(key.fingerprint(keys::HashAlg::Sha256).to_string() == self.0)
    }
}

pub fn error(value: impl std::fmt::Display) -> String {
    value.to_string()
}

pub async fn connect(profile: &Profile) -> Result<client::Handle<Pin>> {
    if profile.host.is_empty()
        || profile.username.is_empty()
        || profile.port == 0
        || !profile.fingerprint.starts_with("SHA256:")
    {
        return Err("Check the host, username, port, and SHA256 fingerprint.".into());
    }
    tokio::time::timeout(Duration::from_secs(12), async {
        let config = client::Config {
            keepalive_interval: Some(Duration::from_secs(20)),
            keepalive_max: 3,
            ..Default::default()
        };
        let mut session = client::connect(
            Arc::new(config),
            (profile.host.as_str(), profile.port),
            Pin(profile.fingerprint.clone()),
        )
        .await
        .map_err(|err| {
            format!("SSH connection failed. Check the target and host fingerprint. ({err})")
        })?;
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

pub async fn exec(session: &client::Handle<Pin>, command: String) -> Result<String> {
    let mut channel = session.channel_open_session().await.map_err(error)?;
    channel.exec(true, command).await.map_err(error)?;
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
    name: String,
    #[serde(rename = "type")]
    kind: &'static str,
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

fn safe_path(value: &str) -> bool {
    value.starts_with('/')
        && value.len() <= 4096
        && !value.contains(['\0', '\n', '\r'])
        && (value == "/"
            || value[1..]
                .split('/')
                .all(|part| !matches!(part, "" | "." | "..")))
}

fn quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn hash(data: &[u8]) -> String {
    format!("{:x}", Sha256::digest(data))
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
    let attrs = sftp.symlink_metadata(&path).await.map_err(error)?;
    if !attrs.is_regular() {
        return Err("Select a regular file.".into());
    }
    if attrs.size.unwrap_or(0) > MAX_FILE as u64 {
        return Err("File exceeds 1 MiB.".into());
    }
    if action == "files.read" {
        let file = sftp.open(&path).await.map_err(error)?;
        let mut bytes = Vec::new();
        file.take((MAX_FILE + 1) as u64)
            .read_to_end(&mut bytes)
            .await
            .map_err(error)?;
        if bytes.len() > MAX_FILE {
            return Err("File exceeds 1 MiB.".into());
        }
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
    let content = content
        .filter(|text| text.len() <= MAX_FILE && !text.contains('\0'))
        .ok_or("Enter UTF-8 text of at most 1 MiB.")?;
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

pub async fn terminal_channel(
    profile: &Profile,
    cols: u32,
    rows: u32,
) -> Result<(client::Handle<Pin>, Channel<client::Msg>)> {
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
            &[],
        )
        .await
        .map_err(error)?;
    if profile.persistent {
        let id = Uuid::parse_str(&profile.id).map_err(|_| "Invalid profile ID.")?;
        channel
            .exec(true, format!("tmux new-session -A -s controlnow-{id}"))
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
    struct Fixture;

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

        async fn channel_open_session(
            &mut self,
            _: Channel<russh::server::Msg>,
            _: &mut russh::server::Session,
        ) -> std::result::Result<bool, Self::Error> {
            Ok(true)
        }

        async fn exec_request(
            &mut self,
            channel: russh::ChannelId,
            command: &[u8],
            session: &mut russh::server::Session,
        ) -> std::result::Result<(), Self::Error> {
            assert_eq!(command, b"docker ps");
            session.channel_success(channel)?;
            session.data(
                channel,
                russh::CryptoVec::from_slice(b"fixture container\n"),
            )?;
            session.exit_status_request(channel, 0)?;
            session.eof(channel)?;
            session.close(channel)
        }
    }

    #[tokio::test]
    async fn direct_ssh_without_sync_and_with_host_key_pinning() {
        let key =
            keys::PrivateKey::random(&mut rand_core::OsRng, keys::Algorithm::Ed25519).unwrap();
        let fingerprint = key.fingerprint(keys::HashAlg::Sha256).to_string();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let port = listener.local_addr().unwrap().port();
        let config = Arc::new(russh::server::Config {
            keys: vec![key],
            ..Default::default()
        });
        let fixture = tokio::spawn(async move {
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                let config = config.clone();
                tokio::spawn(async move {
                    if let Ok(session) = russh::server::run_stream(config, stream, Fixture).await {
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
            fingerprint,
            auth: "password".to_string(),
            secret: "fixture-password".to_string(),
            passphrase: None,
            persistent: false,
        };
        let session = connect(&profile).await.unwrap();
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            exec(&session, "docker ps".to_string()),
        )
        .await
        .unwrap();
        assert_eq!(result.unwrap(), "fixture container");
        profile.fingerprint = format!("SHA256:{}", "A".repeat(43));
        assert!(connect(&profile).await.is_err());
        fixture.abort();
    }
}
