use std::fs::{self, OpenOptions};
use std::io::Write;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tauri::{AppHandle, Manager};

use crate::transfer::TransferManager;
use crate::{adb, config, scrcpy, tools};

static CLEANUP_ONCE: AtomicBool = AtomicBool::new(false);

const LOG_DIR_NAME: &str = "com.androideck.desktop";
const LOG_MAX_BYTES: u64 = 512 * 1024;

fn log_path() -> Option<std::path::PathBuf> {
    let base = std::env::var_os("LOCALAPPDATA")
        .map(std::path::PathBuf::from)
        .or_else(|| std::env::var_os("TEMP").map(std::path::PathBuf::from))?;
    Some(base.join(LOG_DIR_NAME).join("logs").join("app.log"))
}

/// Append a line to the app log. Never panics and ignores all I/O errors.
pub fn log(message: &str) {
    let Some(path) = log_path() else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(meta) = fs::metadata(&path) {
        if meta.len() > LOG_MAX_BYTES {
            let old = path.with_extension("old.log");
            let _ = fs::remove_file(&old);
            let _ = fs::rename(&path, &old);
        }
    }
    let seconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(file, "[{seconds}] {message}");
    }
}

pub fn install_panic_hook() {
    std::panic::set_hook(Box::new(|info| {
        let thread = std::thread::current();
        let name = thread.name().unwrap_or("unnamed");
        log(&format!("PANIC [{name}]: {info}"));
    }));
}

#[cfg(windows)]
pub fn show_fatal_error(message: &str) {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};

    let text: Vec<u16> = std::ffi::OsStr::new(message)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let title: Vec<u16> = std::ffi::OsStr::new("Android Deck")
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            text.as_ptr(),
            title.as_ptr(),
            MB_OK | MB_ICONERROR,
        );
    }
}

#[cfg(not(windows))]
pub fn show_fatal_error(message: &str) {
    eprintln!("{message}");
}

/// Assign the app process to a kill-on-close job object so app-owned children
/// (adb server on port 5038, scrcpy, transfer adb processes) die even if the
/// app crashes or is terminated from Task Manager.
#[cfg(windows)]
pub fn init_job_object() {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Threading::GetCurrentProcess;

    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            log("job object: CreateJobObjectW failed; relying on explicit cleanup");
            return;
        }

        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let set_ok = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const std::ffi::c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if set_ok == 0 {
            log("job object: SetInformationJobObject failed; relying on explicit cleanup");
            let _ = CloseHandle(job);
            return;
        }

        if AssignProcessToJobObject(job, GetCurrentProcess()) == 0 {
            log("job object: AssignProcessToJobObject failed; relying on explicit cleanup");
            let _ = CloseHandle(job);
            return;
        }

        // Keep the handle open for the lifetime of the process. When the
        // process exits (normally or by crash) Windows closes it and kills the
        // whole job. Intentionally not closed here.
        log("job object: kill-on-close enabled");
    }
}

#[cfg(not(windows))]
pub fn init_job_object() {}

#[cfg(windows)]
pub fn terminate_pid(pid: u32) {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{OpenProcess, TerminateProcess, PROCESS_TERMINATE};

    unsafe {
        let handle = OpenProcess(PROCESS_TERMINATE, 0, pid);
        if !handle.is_null() {
            let _ = TerminateProcess(handle, 1);
            let _ = CloseHandle(handle);
        }
    }
}

#[cfg(not(windows))]
pub fn terminate_pid(_pid: u32) {}

pub fn show_main_window(app: &AppHandle) {
    let Some(main) = app.get_webview_window("main") else {
        log("show_main_window: main window not found");
        return;
    };
    if let Err(err) = main.show() {
        log(&format!("show_main_window: show failed: {err}"));
    }
    if let Err(err) = main.maximize() {
        log(&format!("show_main_window: maximize failed: {err}"));
    }
    let _ = main.set_focus();
    if let Some(splash) = app.get_webview_window("splash") {
        let _ = splash.close();
    }
}

/// Safety net: if the main frontend never calls `finish_loading` (JS error,
/// frozen webview, ...), still reveal the main window after the timeout.
pub fn spawn_loading_watchdog(app: AppHandle) {
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(8));
        let visible = app
            .get_webview_window("main")
            .and_then(|window| window.is_visible().ok())
            .unwrap_or(false);
        if !visible {
            log("loading watchdog: main window still hidden, revealing it");
            show_main_window(&app);
        }
    });
}

/// Clean up every process/resource owned by this app. Only touches the app's
/// own adb server on port 5038 (never the default 5037 server).
pub fn exit_cleanup(app: &AppHandle) {
    if CLEANUP_ONCE.swap(true, Ordering::SeqCst) {
        return;
    }
    log("exit cleanup: start");

    if let Some(manager) = app.try_state::<TransferManager>() {
        manager.cancel_all();
    }
    crate::transfer::force_cleanup();
    scrcpy::terminate_all();

    let settings = config::load(app).settings;
    let adb_path = tools::resolve(app, &settings).adb.path;
    let _ = adb::run_with_timeout(&adb_path, &["kill-server"], Duration::from_secs(2));

    log("exit cleanup: done");
}
