# ControlNow

ControlNow is a local-first SSH workspace. Add a host and connect from the installed app without an account. SSH, SFTP, Docker and Compose, libvirt, Nginx, and UFW run directly from the device to the selected host. The host's SSH fingerprint is checked before credentials are sent.

## Downloads

[GitHub Releases](https://github.com/alijvhr/ControlNow/releases) provides an ARM64 Android APK, a Windows x64 installer, an x86-64 Linux AppImage, and a static PWA ZIP. Use the packaged app for direct SSH. The browser PWA can manage and sync the vault. Conventional browsers have no raw TCP transport for SSH.

For Linux, make the AppImage executable and run it. Linux desktop requirements include WebKitGTK 4.1. For Android, download the APK and install it through your device's package installer. Enable **Keep shell in tmux** on a profile to reattach to the same remote shell from another device.

## Sync

The device keeps profiles encrypted in the app's local storage. Open **Vault sync** to connect to your ControlNow Server and enter its vault password. Sync shares connection profiles and credentials across devices. Existing local edits queue for upload until the sync server is reachable. Turning sync off keeps the local vault and direct connections available.

The browser PWA can be served as static files at the root of an HTTPS origin. Add that origin to the sync server's allowed client origins if you want to use browser sync.

## Build

Use Node.js 24, Rust stable, and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for your target.

```sh
npm ci
npm test
npm run build
npm run tauri -- build
```

For Android, also run `npm run tauri -- android init` and `npm run tauri -- android build --apk --target aarch64`. An Android release APK needs a signature. The GitHub workflow uses the repo's Android signing secrets and verifies the resulting APK before publication. The workflow builds the release version from `package.json`; keep the Rust and Tauri config versions aligned when bumping it.
