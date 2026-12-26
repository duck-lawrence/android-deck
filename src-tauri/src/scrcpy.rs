use std::path::Path;
use std::process::Command;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Launch scrcpy in its own separate window without blocking the app.
pub fn launch(
    scrcpy_path: &str,
    adb_path: &str,
    serial: &str,
    args: &[String],
) -> Result<(), String> {
    let path = Path::new(scrcpy_path);
    if !path.is_file() {
        return Err(format!("scrcpy.exe not found at: {scrcpy_path}"));
    }

    let mut cmd = Command::new(path);
    if let Some(dir) = path.parent() {
        cmd.current_dir(dir);
    }
    cmd.env("ANDROID_ADB_SERVER_PORT", crate::tools::ADB_SERVER_PORT);
    cmd.env("ADB", adb_path);

    // Make sure scrcpy's child adb resolution finds the same adb we resolved.
    if let Some(adb_dir) = Path::new(adb_path).parent() {
        if !adb_dir.as_os_str().is_empty() && adb_dir.join("adb.exe").is_file() {
            let mut paths = vec![adb_dir.to_path_buf()];
            if let Some(existing) = std::env::var_os("PATH") {
                paths.extend(std::env::split_paths(&existing));
            }
            if let Ok(joined) = std::env::join_paths(paths) {
                cmd.env("PATH", joined);
            }
        }
    }

    cmd.arg("-s").arg(serial);
    cmd.args(args);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    cmd.spawn()
        .map(|_| ())
        .map_err(|e| format!("Failed to launch scrcpy: {e}"))
}
