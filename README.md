# Android Deck

A lightweight desktop app to manage Android devices over **USB** or **Wi-Fi**:
detect USB devices instantly, pair (`adb pair`) / connect (`adb connect`) over
wireless, and launch **scrcpy** with a single click — no more typing commands or
opening the scrcpy folder manually in a terminal.

> Platform: **Windows**. Built with **Tauri v2** (Rust + WebView2), so the
> binary is small and starts fast.

## Features

- Save **device presets** (name, IP, connect port, pair port, scrcpy arguments).
- **USB plug-and-play**: plug in a phone with USB debugging enabled and it
  appears automatically with **Open scrcpy** and **Reconnect** actions.
- **One-click pair & connect**: enter the 6-digit code once and the app runs
  `adb pair` then `adb connect` for you.
- **Launch scrcpy** per device with dedicated arguments (or the defaults).
- **Monitor connected devices** with a live view (auto-refreshes every 3s) and
  act on each row: **Open scrcpy**, **Disconnect** (Wi-Fi) or **Reconnect**
  (USB).
- **Bundled tools**: `adb` and `scrcpy` are included in the installer, so the
  target machine needs no pre-installed platform-tools or scrcpy.
- **Isolated adb server**: the app talks to its own adb server on port `5038`,
  leaving any adb server on the default port `5037` untouched.
- Configure **adb / scrcpy paths** to override the bundled copies, or reset to
  bundled with **Use bundled tools**, and check the tools from within the app.

## Requirements

- **End users**: Windows 10/11 only (WebView2 Runtime is included by default on
  Windows 10/11). `adb`, `scrcpy` and PATH setup are not required.
- **Building from source**:
  - **Rust** (stable, MSVC toolchain): https://rustup.rs
  - **Node.js** 18+ and npm.
  - The build script downloads pinned official releases (adb 37.0.1 and scrcpy
    4.1) and verifies their SHA-256 checksums.

## Setup & run (dev)

```powershell
npm install
npm run tools:fetch
npm run tauri dev
```

## Build

```powershell
npm run tauri build
```

The `beforeBuildCommand` hook runs `tools:fetch` automatically. Installers
(`.msi` / `.exe`) are written to `src-tauri\target\release\bundle\`.

On a fresh machine, Rust requires **Visual Studio Build Tools** with the
"Desktop development with C++" workload:

```powershell
rustup default stable-msvc
```

## Usage

### USB

1. On the phone, enable **Developer options → USB debugging**, then plug it in
   and accept the RSA authorization prompt.
2. The device appears automatically under **Devices** and **Connected**.
3. Click **Open scrcpy** to mirror it, or **Reconnect** if adb reports it as
   offline/unauthorized. USB devices are not saved as presets.

### Wi-Fi

1. On the phone, enable **Developer options → Wireless debugging**.
2. Open the app → **Settings** tab. The bundled tools are used automatically;
   click **Check tools** to verify them. Use **Auto-detect** or **Browse...**
   only if you want to override them with external copies.
3. **Devices → Add device**: enter a name, the connect IP + port and (when
   needed) the pair IP + port with the **6-digit code** shown on the phone.
4. Click **Save** — the app pairs and connects automatically.
5. Click **Open scrcpy** to mirror and control the phone screen.

## Notes & troubleshooting

- **The device is still listed but shows Offline.** This is normal: Android
  assigns a **random connect port** every time Wireless debugging is toggled
  off/on or the phone is rebooted, and the **pairing code is single-use** (some
  ROMs such as MIUI/HyperOS require pairing again after a reboot). The app keeps
  your device saved — just open Wireless debugging on the phone, update the port
  in the device card (inline field) and click **Connect**, or open **Edit** to
  update the pairing port and enter the new code. The app cannot keep the port
  fixed; that is defined by the phone.
- **The window no longer freezes.** adb commands run on a worker thread with a
  hard timeout (15s for read-only commands, 30s for `connect`/`pair`), so a slow
  or unreachable device reports an error instead of hanging the UI.
- **USB devices are temporary.** They are shown while plugged in and disappear
  when unplugged; a phone connected both over USB and Wi-Fi appears as two
  separate entries.
- **Bundled tools & licenses.** The installer ships official adb 37.0.1 and
  scrcpy 4.1 builds fetched at build time with pinned SHA-256 checksums. Their
  license files (`NOTICE.txt` for platform-tools, `LICENSE.txt` for scrcpy) are
  included under `tools/` in the installed resources.
- **USB drivers.** A few phone brands still require their USB/ADB driver (or
  Google USB Driver) on Windows; enabling USB debugging and accepting the RSA
  prompt on the phone is always required.
- **No internet needed at runtime.** Tools are bundled in the installer; the
  build machine (or CI) downloads them once.

## Project structure

```
android-deck/
├─ scripts/
│  └─ fetch-tools.mjs        # downloads/stages pinned adb + scrcpy
├─ src/                     # Frontend (plain HTML/CSS/JS)
│  ├─ index.html
│  ├─ styles.css
│  └─ main.js
├─ src-tauri/               # Rust backend
│  ├─ src/
│  │  ├─ main.rs
│  │  ├─ lib.rs             # registers the Tauri commands
│  │  ├─ commands.rs        # commands exposed to the frontend
│  │  ├─ adb.rs             # adb command wrapper
│  │  ├─ scrcpy.rs          # scrcpy launcher
│  │  ├─ tools.rs           # bundled/custom tool resolver + adb port
│  │  ├─ config.rs          # read/write the JSON config
│  │  └─ models.rs          # data structs
│  ├─ resources/tools/      # generated by tools:fetch (gitignored)
│  ├─ capabilities/
│  ├─ Cargo.toml
│  └─ tauri.conf.json
├─ package.json
└─ README.md
```

The configuration is stored at `%APPDATA%\com.androideck.desktop\config.json`.

## Download

Windows installers (`.msi` / `.exe`) are built automatically and attached to
[**Releases**](../../releases) whenever a version tag is pushed.
Download the files from the **Assets** section of the latest release.

### Creating a release

```powershell
# 1. Bump the version in package.json, src-tauri/Cargo.toml and src-tauri/tauri.conf.json
# 2. Create and push a tag (the workflow triggers on tags starting with "v")
git tag v<X.Y.Z>
git push origin v<X.Y.Z>
```

GitHub Actions ([`.github/workflows/release.yml`](.github/workflows/release.yml))
builds on Windows and creates a **draft release** with the installers attached.
Go to Releases → edit the notes (if needed) → **Publish**.

## License

[MIT](LICENSE). Bundled third-party tools keep their own licenses: scrcpy
(Apache-2.0) and Android Platform Tools (Apache-2.0).
