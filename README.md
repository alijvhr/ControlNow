# ControlNow

ControlNow is a local-first SSH workspace. Add a host and connect from the installed app without an account. SSH, SFTP, Docker and Compose, libvirt, Nginx, and UFW run directly from the device to the selected host. The host's SSH fingerprint is checked before credentials are sent.

You can enter a known SHA256 fingerprint when saving a server, or leave it blank and compare the fingerprint shown on first connection with one from your server administrator. Approving it saves the fingerprint to the profile. If the server later presents a different key, ControlNow shows both fingerprints and waits for you to verify and approve the replacement before connecting.

Choose **Private key** and leave the key blank to use the current device's SSH agent or standard private-key files in the current user's `.ssh` directory. Load encrypted local keys into the agent before connecting. On devices where the app cannot access an agent or key files, paste a private key into the profile.

To reuse a key across servers, open **Settings → SSH keys → Add key**. You can also choose **Add SSH key** directly in the server editor under **Private key**. Enter a name, choose an OpenSSH or PEM private key file or paste its contents, and enter the passphrase if needed. In each server profile, choose **Private key** and select the saved key.

To move servers to another device without sync, open **Settings → Servers**. **Export** writes your servers and the SSH keys they use to a file encrypted with a password you choose; installed apps show the text to copy and save as a file. **Import** reads that file and adds its servers without overwriting existing ones.

The installed app supports hybrid post-quantum key exchange with ML-KEM and SNTRUP, as well as Curve25519, NIST ECDH, and SHA-2 Diffie–Hellman. It checks the pinned host fingerprint regardless of which key exchange is negotiated.

## Host administration

- **Journal** searches messages with `journalctl` and filters by unit, time range, priority, or current boot. Use **Load older** to continue through results; terminal colours are shown, and adjacent entries with the same header share one row.
- **Systemd** searches installed and loaded units. Select a unit to open its configuration files, view its journal, or run start, stop, reload, restart, enable, or disable. Use **Daemon reload** after editing unit files. Actions use the connected account's existing systemd permissions.
- **Nginx → Logs** reads recent lines from accessible default and configured access and error log files. Select the file and line count, then filter the loaded lines. **Clear log** erases the selected file's contents after you confirm. **Templates** lists `/etc/nginx/templates` with its subdirectories.
- **Cron** edits, enables, and disables jobs in the connected user's crontab, `/etc/crontab`, and `/etc/cron.d`. Changing the system files needs write access to them.
- **Users** lists accounts and groups, adds and removes users, changes passwords (sent on stdin) and shells, locks or unlocks passwords, and edits group membership. Use the account menu to edit `~/.ssh/authorized_keys` or generate an Ed25519 key pair with an optional passphrase. The private key stays on the host. **SSHD config** edits `/etc/ssh/sshd_config` and validates with `sshd -t` before replacing it. Reload sshd separately to apply changes. Changes need a root SSH user, and so does showing the lock state.
- **dnconfig → Install dnconfig** downloads the released tool, runs Initial Configuration, and installs `config-ubuntu`. Each installed repository lists the files changed on this server: select a path to compare it with Gitea, use its menu to push or discard it, or use **Sync** / **Discard all changes** for the whole repository. **Sync all changes** and **Pull updates** at the top act on every repository. **Token, setup and updates** holds the saved token, the individual setup items (Initial Configuration, Docker, Nginx) and **Update dnconfig**. Enter a Gitea repository token to load and install private config repositories or pull and sync their updates. In the file explorer, use **Add to config** to push a file or folder. The picker lets you enter a token or reuse the device’s saved token for that host. Setup needs root or passwordless sudo and the download needs `curl` on the host. In the browser panel, token entry requires ControlNow Server 1.7.0 or later.
- **Firewall → Export / Import** lists all UFW rules as one `ufw` rule per line to copy; the browser panel can also download them as `ufw-rules-<host>.txt`. Import adds rules from such a file (or pasted text) after you review them; only allow, deny, reject, limit and route lines are accepted, and existing rules are kept.
- **Docker → Logs** and **Compose → Logs** use xterm to display ANSI colors and formatting.
- **Task manager** samples live CPU usage. Each process has **Kill** (SIGTERM) and **Force kill** (SIGKILL). Container processes use the same CPU capacity as the Docker view when available. Process details also show usage relative to one logical CPU, the scale used for host processes.
- **Compose → Edit file** opens the project's discovered Compose YAML in the editor. After saving, use the project's Compose actions to apply changes.
- **Compose → Renew** recreates and starts the project's containers and removes orphan containers after you confirm. **Build** builds the project's images without restarting containers.
- **Overview → Mounted filesystems** shows capacity, usage, and available space for local mounts.
- **Activity** at the bottom shows app operations and their outcomes. Uploads, downloads, and rsync copies show percentages when the transfer reports progress.

## Terminal

Connecting opens **Overview**. On desktop, select **Disconnect** before choosing another server in the same instance. Run another instance to keep multiple servers connected at once.

If a connection drops, ControlNow detects it within a minute, shows **reconnecting…**, and retries each open terminal with increasing delays of up to 30 seconds. It retries at once when the device comes back online. A refused login or a changed host key stops the retries; choose **Open shell** to try again. A plain shell starts fresh after reconnecting. Enable **Keep shell in tmux** to return to the same session.

Open the terminal’s **+** menu and choose **New host shell** for another host tab, **New tmux session** to start a persistent session, or **Attach to tmux** to pick a live session that is not already open in ControlNow. Closing a tmux tab detaches it so you can reopen it later. The host needs tmux installed, and tmux tabs in the browser panel require ControlNow Server 1.6.0 or later.

Open **Shell** from a running Docker container to give it a separate tab. Container sessions try Bash first and then sh. Browser-panel container shells require ControlNow Server 1.4.1 or later.

Each tab handles xterm colors, keyboard arrows, and the on-screen arrow buttons. Use the font size controls on the terminal toolbar, or pinch with two fingers, to adjust text on the current device. Use **Snippets** to save, edit, delete, or insert a single-line command. Snippets are stored on the current device. Insertion leaves the command at the prompt for review before pressing Enter.

Drag with a mouse, or touch and hold then drag, to select text in the terminal and Docker logs. On touch screens, drag the handles at either end of the terminal selection to adjust it, then tap the floating **Copy** button; tapping elsewhere clears it. Use **Copy** to copy the selection. In Docker logs, **Copy** copies the displayed log when there is no selection. In the terminal, **Ctrl+C** copies selected text and **Ctrl+V** pastes. To interrupt a running command, toggle the terminal's on-screen **Ctrl** button and press **C**.

Use **Paste** in the terminal toolbar to insert text from the system clipboard. When the browser blocks direct clipboard access, paste into the dialog using the keyboard or touch menu, then choose **Paste**.

## Virtual machines

In **Machines**, open a VM's **Details** to see its CPU and memory, attached disks, network interfaces, and IP addresses available from libvirt. IP discovery uses DHCP leases, the guest agent, and the host's ARP table. Available addresses depend on how the VM is configured and whether it is running.

**Edit hardware** changes a VM's vCPUs, memory, disks, CD-ROM media, network interfaces, and autostart, and edits its libvirt XML for everything else. Changes are saved to the persistent configuration and applied to a running VM where libvirt allows it; otherwise the app says they take effect after a full shutdown and start. Detaching a disk keeps its image file, and shrinking a disk (only while shut off) requires typing the VM name.

## File transfers

In **Files**, upload files from the device or download a regular file. Uploads and browser-panel downloads support up to 100 MiB per file. Uploads require a new filename at the destination. The installed app saves downloads to its Downloads directory, uses a new filename when one already exists, and displays the saved path. Android uses the app's Downloads directory.

Open a remote entry's **Actions** menu to copy its absolute path, change its octal permissions, copy, move, rename, or delete it. Copy and move take an absolute destination path and protect existing entries. **Disk usage** displays usage for each immediate file and directory. The current directory's total covers its own filesystem, with mounted children measured separately.

Open a compressed file to see its contents, or choose **Extract** to unpack it into a new path; existing entries are never overwritten. Tar archives (plain, gzip, bzip2, xz, zstd), zip, and single `.gz`, `.bz2`, `.xz`, and `.zst` files are supported. Zip files need `unzip` on the host.

Use Up and Down to navigate the file list and Enter to open the focused entry. Type to return to the filter. Select entries using their checkboxes to remove them, rename them with a regular expression, move or copy them to a directory, or download the selected regular files.

Remote listings use one command to fetch the current directory and its children's entries. The explorer caches those listings for 30 seconds and fetches the next level in the background as you navigate.

Open **Rsync explorer** to copy a file or directory to the opposite pane. In the desktop app, the panes browse local files and the connected host. Install `rsync` on the local machine's `PATH` and on the SSH host. In the browser panel both panes browse the panel host, which needs `rsync`. Existing destination files are kept. Android supports the file manager's individual uploads and downloads.

## File editor

Open a text file in **Files** and select **Edit**. The editor follows the app theme, with Darcula syntax colours in the dark theme. On Linux and Windows select **Detach editor** to keep the file in its own window while you browse or open other files. Save from a detached window while its server is connected in the main window.

| Shortcut | Action |
| --- | --- |
| Shift+Delete | Delete the current or selected lines |
| Ctrl+Alt+Up / Down | Move the current or selected lines |
| Ctrl+D | Duplicate the selection or current line |
| Ctrl+W | Expand the selection toward the enclosing block |
| Ctrl+F | Find |
| Ctrl+R | Replace |

Find and Replace support case-sensitive, whole-word, and regular expression matching. Use **Replace All** to apply the replacement throughout the file.

Set the editor and viewer font family, size, and line height in **Settings → Appearance → Editor font**. On a touch screen, pinch with two fingers on an open file to change the size. Each line or paragraph takes its own text direction, so right-to-left lines such as Persian align to the right.

## Downloads

[GitHub Releases](https://github.com/alijvhr/ControlNow/releases) provides an ARM64 Android APK, a Windows x64 installer, an x86-64 Linux AppImage, and a PWA ZIP. Use the packaged app for direct SSH. The static PWA can manage and sync the vault. The Linux service can use the same PWA to serve an authenticated control panel for its own host. [Install the single-host web panel](https://github.com/alijvhr/ControlNow-Server#single-host-linux-web-panel)

For Linux, make the AppImage executable and run it. Linux desktop requirements include WebKitGTK 4.1. For Android, download the APK and install it through your device's package installer. Enable **Keep shell in tmux** on a profile to reattach to the same remote shell from another device.

## App updates

Find your current ControlNow version in **Settings**. Web links in the installed app open in your system browser.

On Windows x64, Linux x86-64 AppImage, or ARM64 Android, ControlNow checks for updates at startup and shows a blue dot when a newer version is available. To check again, open **App updates** and select **Check for updates**. Select **Install update** and save any open files before installing. Windows updates use the existing installation directory and reopen the app with its existing profile vault. Linux updates replace the running AppImage at its current path, which must be writable. Users on 1.2.0 or earlier need to install an updater-enabled release from GitHub once.

On Android, ControlNow downloads the signed APK inside the app and opens the system installer. The first time, Android asks you to allow ControlNow to install apps; allow it, then select **Install update** again. Android only accepts an update signed with the same key as the installed app.

After an update, ControlNow removes its leftover files at the next launch: the downloaded installer from the Windows temp directory and the APK from the Android app cache. The Linux AppImage updater removes its backup when the install finishes.

For the PWA, deploy the updated ZIP to your host. The PWA always loads the deployed version when it is online. Each release names its offline cache after its version, so the first visit after a deploy replaces the offline copy and deletes the old one.

## Sync

The device keeps profiles and named SSH keys encrypted in the app's local storage. Open **Vault sync** to connect to your ControlNow Server and enter its vault password. New and imported servers stay local by default. In the server editor, turn on **Sync with remote vault** to share a connection, its credentials and its selected named key. Shared keys remain in the vault until removed from Settings. Turning the switch off saves a separate local copy while keeping the original synced. Removing a synced server deletes it on every connected device on the next sync. Named SSH key sync requires ControlNow Server 1.5.0 or later. Edits to synced servers queue for upload until the sync server is reachable. Turning sync off keeps the local vault and direct connections available.

The browser PWA can be served as static files at the root of an HTTPS origin. Add that origin to the sync server's allowed client origins if you want to use browser sync.

## Build

Use Node.js 24, Rust stable, and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for your target.

The file editor and the terminal UI are the shared packages in `packages/editor` ([ide-editor](https://github.com/alijvhr/ide-editor), CodeMirror 6) and `packages/terminal` ([ide-terminal](https://github.com/alijvhr/ide-terminal)), Git submodules on their `1.x` branch that CodeNow also uses; change them in their repositories. Clone with `--recurse-submodules` or run `git submodule update --init` first.

```sh
npm ci
npm test
npm run build
npm run tauri -- build
```

For Android, run `npm run tauri -- android init`, copy `src-tauri/icons/android/.` into `src-tauri/gen/android/app/src/main/res/`, then run `npm run tauri -- android build --apk --target aarch64`. An Android release APK needs a signature. The GitHub workflow uses the repo's Android signing secrets and verifies the resulting APK before publication. The workflow builds the release version from `package.json`; keep the Rust and Tauri config versions aligned when bumping it.

## Release signing

GitHub Actions uses `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` to sign the release AppImage and NSIS installer for the in-app updater. Keep a secure backup of the matching key and password. Installed apps trust the public key in `src-tauri/tauri.conf.json`, so replacing that key requires users to install a new release manually. [Tauri updater signing](https://v2.tauri.app/plugin/updater/#signing-updates)

Windows publisher signing uses Authenticode. Obtain a publicly trusted code-signing certificate or create an Azure Artifact Signing account with a **Public Trust** certificate profile and grant your CI identity the **Artifact Signing Certificate Profile Signer** role. Configure Windows Tauri `bundle.windows.signCommand` to sign each file Tauri passes as `%1`, including the app executable and NSIS installer, with a SHA-256 timestamp. Tauri then generates the updater signature over the final installer bytes. Verify the app executable and installer on Windows with `signtool verify /pa /v /tw <file>`. [Tauri Windows code signing](https://v2.tauri.app/distribute/sign/windows/) · [Microsoft signing integrations](https://learn.microsoft.com/en-us/azure/artifact-signing/how-to-signing-integrations)

For Azure, install `artifact-signing-cli` with `cargo install artifact-signing-cli --locked` on the Windows runner before the Tauri build. Set `AZURE_CLIENT_ID`, `AZURE_TENANT_ID` and `AZURE_CLIENT_SECRET` from GitHub Actions secrets in the build step. Add `src-tauri/tauri.windows.conf.json` with the command below and use your account's regional endpoint, account name and certificate profile. [Tauri Azure Artifact Signing setup](https://v2.tauri.app/distribute/sign/windows/#azure-artifact-signing)

```json
{
    "bundle": {
        "windows": {
            "signCommand": "artifact-signing-cli -e https://wus2.codesigning.azure.net -a MyAccount -c MyProfile -d ControlNow %1"
        }
    }
}
```

A valid publisher signature can help build SmartScreen reputation over successive releases. New downloads can still show a reputation warning. If Defender Antivirus reports a malware detection on a clean release, submit the affected file and detection name to Microsoft for review. [SmartScreen reputation](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/smartscreen-reputation) · [Microsoft file submission](https://www.microsoft.com/en-us/wdsi/filesubmission)
