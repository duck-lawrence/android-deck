# Android Deck

**Android Deck** is a lightweight Windows app for managing Android phones over **USB** or **Wi-Fi**. Mirror and control your phone with scrcpy, pair and connect wireless devices, and transfer files in both directions — all from one clean, modern interface.

No separate adb or scrcpy installation is required: everything needed is bundled with the app.

## Highlights

- **Works out of the box** — adb and scrcpy are included in the installer.
- **USB and Wi-Fi** — detect USB phones automatically, or pair and connect over Wireless debugging with a 6-digit code.
- **One-click screen mirroring** — open scrcpy for any connected phone with its own saved settings.
- **File transfer** — send and receive files and folders over USB or Wi-Fi, with drag-and-drop, progress, and cancel.
- **SD card support** — mounted removable storage appears automatically alongside internal storage.
- **Light, dark, or system theme** — follow Windows or choose your preferred look.
- **Clean and self-contained** — closing the app also closes its scrcpy windows and private adb server, without affecting other adb tools on your PC.

## Getting started

### Connect over USB

1. On your phone, enable **Developer options → USB debugging**.
2. Plug the phone into your PC and accept the authorization prompt.
3. Open **Android Deck** — the phone appears under **Devices**.

### Connect over Wi-Fi

1. On your phone, enable **Developer options → Wireless debugging**.
2. In Android Deck, click **Add Wi-Fi device**.
3. Enter the phone's IP address, ports, and the pairing code shown on the phone.
4. Save — Android Deck pairs and connects automatically.

### Mirror and transfer

- Click **Open screen** to mirror and control the phone with scrcpy.
- Open **Files** to browse your phone, send files to it, or save files to your PC. Drag and drop files from Windows Explorer directly into the Files tab.

## Download

Download the latest Windows installer (`.msi` or `.exe`) from the [**Releases**](../../releases) page.

**System requirements:** Windows 10 or 11. A USB/ADB driver may still be required for some phone brands.

## License

Android Deck is released under the [MIT License](LICENSE).

Bundled third-party tools retain their own licenses: [scrcpy](https://github.com/Genymobile/scrcpy) (Apache-2.0) and [Android Platform Tools](https://developer.android.com/tools/releases/platform-tools) (Apache-2.0). License notices are included with the app.
