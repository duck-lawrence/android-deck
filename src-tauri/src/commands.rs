use std::path::Path;
use std::time::Duration;

use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

use crate::models::{ConnectedDevice, DetectionResult, Device, Settings, ToolStatus};
use crate::tools::{ResolvedTool, ResolvedTools};
use crate::transfer::{self, LocalItem, RemoteEntry, TransferManager, TransferOutcome};
use crate::{adb, config, detect, scrcpy, tools};

fn resolved_tools(app: &AppHandle) -> ResolvedTools {
    let settings = config::load(app).settings;
    tools::resolve(app, &settings)
}

fn adb_path(app: &AppHandle) -> String {
    resolved_tools(app).adb.path
}

/// Run a blocking operation on a worker thread so the UI/main thread never
/// freezes while adb is working.
async fn blocking<T, F>(f: F) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn get_settings(app: AppHandle) -> Settings {
    config::load(&app).settings
}

#[tauri::command]
pub fn save_settings(app: AppHandle, settings: Settings) -> Result<(), String> {
    let mut cfg = config::load(&app);
    cfg.settings = settings;
    config::save(&app, &cfg)
}

#[tauri::command]
pub fn list_devices(app: AppHandle) -> Vec<Device> {
    config::load(&app).devices
}

#[tauri::command]
pub fn save_device(app: AppHandle, mut device: Device) -> Result<Device, String> {
    let mut cfg = config::load(&app);

    if device.id.trim().is_empty() {
        device.id = uuid::Uuid::new_v4().to_string();
    }
    if device.connect_port == 0 {
        device.connect_port = 5555;
    }

    match cfg.devices.iter().position(|d| d.id == device.id) {
        Some(pos) => cfg.devices[pos] = device.clone(),
        None => cfg.devices.push(device.clone()),
    }

    config::save(&app, &cfg)?;
    Ok(device)
}

#[tauri::command]
pub fn delete_device(app: AppHandle, id: String) -> Result<(), String> {
    let mut cfg = config::load(&app);
    cfg.devices.retain(|d| d.id != id);
    config::save(&app, &cfg)
}

#[tauri::command]
pub async fn list_connected(app: AppHandle) -> Result<Vec<ConnectedDevice>, String> {
    let adb = adb_path(&app);
    blocking(move || {
        let output = adb::run(&adb, &["devices", "-l"])?;
        Ok(adb::parse_devices(&output))
    })
    .await
}

#[tauri::command]
pub async fn adb_pair(app: AppHandle, host_port: String, code: String) -> Result<String, String> {
    let adb = adb_path(&app);
    blocking(move || {
        adb::run_with_timeout(&adb, &["pair", &host_port, &code], adb::CONNECT_TIMEOUT)
    })
    .await
}

#[tauri::command]
pub async fn adb_connect(app: AppHandle, host_port: String) -> Result<String, String> {
    let adb = adb_path(&app);
    blocking(move || adb::run_with_timeout(&adb, &["connect", &host_port], adb::CONNECT_TIMEOUT))
        .await
}

#[tauri::command]
pub async fn adb_disconnect(app: AppHandle, host_port: String) -> Result<String, String> {
    let adb = adb_path(&app);
    blocking(move || adb::run(&adb, &["disconnect", &host_port])).await
}

/// Reconnect non-online devices (offline/unauthorized). `adb reconnect offline`
/// is safe for an already-online USB device; kicking a USB transport with
/// `adb -s <serial> reconnect` can drop it until the adb server is restarted.
#[tauri::command]
pub async fn adb_reconnect(app: AppHandle) -> Result<String, String> {
    let adb = adb_path(&app);
    blocking(move || adb::run(&adb, &["reconnect", "offline"])).await
}

/// Restart the app's isolated adb server (port 5038 only) so Windows rescans
/// USB devices. Useful to recover a USB device that disappeared from the server.
#[tauri::command]
pub async fn adb_rescan(app: AppHandle) -> Result<String, String> {
    let adb = adb_path(&app);
    blocking(move || {
        let _ = adb::run_with_timeout(&adb, &["kill-server"], Duration::from_secs(5));
        adb::run_with_timeout(&adb, &["devices", "-l"], adb::DEFAULT_TIMEOUT)
    })
    .await
}

#[tauri::command]
pub async fn adb_kill_server(app: AppHandle) -> Result<String, String> {
    let adb = adb_path(&app);
    blocking(move || adb::run(&adb, &["kill-server"])).await
}

#[tauri::command]
pub fn launch_scrcpy(app: AppHandle, serial: String, args: Vec<String>) -> Result<(), String> {
    let resolved = resolved_tools(&app);
    scrcpy::launch(&resolved.scrcpy.path, &resolved.adb.path, &serial, &args)
}

fn build_tool_status(adb_tool: ResolvedTool, scrcpy_tool: ResolvedTool) -> ToolStatus {
    let adb = adb_tool.path;
    let adb_source = adb_tool.source;
    let (adb_ok, adb_message) = match adb::run(&adb, &["version"]) {
        Ok(output) => {
            let version = output
                .lines()
                .find(|l| !l.trim().is_empty())
                .unwrap_or("adb is ready")
                .to_string();
            (true, version)
        }
        Err(err) => (false, err),
    };

    let scrcpy_path = scrcpy_tool.path;
    let scrcpy_source = scrcpy_tool.source;
    let scrcpy_ok = Path::new(&scrcpy_path).is_file();
    let scrcpy_message = if scrcpy_ok {
        format!("Found scrcpy: {scrcpy_path}")
    } else {
        format!("scrcpy not found at: {scrcpy_path}")
    };

    ToolStatus {
        adb_ok,
        adb_path: adb,
        adb_source,
        adb_message,
        scrcpy_ok,
        scrcpy_path,
        scrcpy_source,
        scrcpy_message,
    }
}

#[tauri::command]
pub async fn check_tools(app: AppHandle) -> ToolStatus {
    let resolved = resolved_tools(&app);

    tauri::async_runtime::spawn_blocking(move || build_tool_status(resolved.adb, resolved.scrcpy))
        .await
        .unwrap_or_else(|e| ToolStatus {
            adb_ok: false,
            adb_path: String::new(),
            adb_source: String::new(),
            adb_message: format!("Tool check failed: {e}"),
            scrcpy_ok: false,
            scrcpy_path: String::new(),
            scrcpy_source: String::new(),
            scrcpy_message: String::new(),
        })
}

#[tauri::command]
pub fn get_bundled_tools(app: AppHandle) -> tools::BundledToolsInfo {
    tools::bundled_info(&app)
}

#[tauri::command]
pub async fn detect_tools() -> DetectionResult {
    tauri::async_runtime::spawn_blocking(detect::detect)
        .await
        .unwrap_or_default()
}

#[tauri::command]
pub async fn pick_tool_file(app: AppHandle, kind: String) -> Result<Option<String>, String> {
    let title = if kind == "scrcpy" {
        "Select scrcpy.exe"
    } else {
        "Select adb.exe"
    };

    let picked = app
        .dialog()
        .file()
        .set_title(title)
        .add_filter("Executable", &["exe"])
        .blocking_pick_file();

    Ok(picked
        .and_then(|f| f.into_path().ok())
        .map(|p| p.to_string_lossy().to_string()))
}

/* ---------------------- File transfers ---------------------- */

#[tauri::command]
pub fn pick_local_files(app: AppHandle) -> Result<Vec<String>, String> {
    let picked = app
        .dialog()
        .file()
        .set_title("Select files to send")
        .blocking_pick_files();
    Ok(picked
        .unwrap_or_default()
        .into_iter()
        .filter_map(|f| f.into_path().ok())
        .map(|p| p.to_string_lossy().into_owned())
        .collect())
}

#[tauri::command]
pub fn pick_local_folder(app: AppHandle, title: Option<String>) -> Result<Option<String>, String> {
    let mut dialog = app.dialog().file();
    if let Some(title) = title {
        dialog = dialog.set_title(title);
    }
    let picked = dialog.blocking_pick_folder();
    Ok(picked
        .and_then(|f| f.into_path().ok())
        .map(|p| p.to_string_lossy().into_owned()))
}

#[tauri::command]
pub async fn inspect_local_paths(paths: Vec<String>) -> Result<Vec<LocalItem>, String> {
    tauri::async_runtime::spawn_blocking(move || transfer::inspect_local_paths(&paths))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn phone_list_dir(
    app: AppHandle,
    serial: String,
    path: String,
) -> Result<Vec<RemoteEntry>, String> {
    let adb = adb_path(&app);
    blocking(move || transfer::list_remote_dir(&adb, &serial, &path)).await
}

#[tauri::command]
pub async fn list_storage_volumes(
    app: AppHandle,
    serial: String,
) -> Result<Vec<transfer::StorageVolume>, String> {
    let adb = adb_path(&app);
    blocking(move || transfer::list_storage_volumes(&adb, &serial)).await
}

#[tauri::command]
pub async fn transfer_push(
    app: AppHandle,
    manager: State<'_, TransferManager>,
    id: String,
    serial: String,
    local_paths: Vec<String>,
    remote_dir: String,
) -> Result<TransferOutcome, String> {
    let adb = adb_path(&app);
    let cancel = manager.register(&id);
    let app_handle = app.clone();
    let transfer_id = id.clone();
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        transfer::push(
            &app_handle,
            &transfer_id,
            &adb,
            &serial,
            &local_paths,
            &remote_dir,
            &cancel,
        )
    })
    .await;
    manager.unregister(&id);
    outcome.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn transfer_pull(
    app: AppHandle,
    manager: State<'_, TransferManager>,
    id: String,
    serial: String,
    remote_paths: Vec<String>,
    local_dir: String,
) -> Result<TransferOutcome, String> {
    let adb = adb_path(&app);
    let cancel = manager.register(&id);
    let app_handle = app.clone();
    let transfer_id = id.clone();
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        transfer::pull(
            &app_handle,
            &transfer_id,
            &adb,
            &serial,
            &remote_paths,
            &local_dir,
            &cancel,
        )
    })
    .await;
    manager.unregister(&id);
    outcome.map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn finish_loading(app: AppHandle) {
    crate::runtime::show_main_window(&app);
}

#[tauri::command]
pub fn cancel_transfer(manager: State<'_, TransferManager>, id: String) -> bool {
    manager.cancel(&id)
}

#[tauri::command]
pub fn open_local_folder(app: AppHandle, path: String) -> Result<(), String> {
    app.opener()
        .open_path(path, None::<&str>)
        .map_err(|e| e.to_string())
}
