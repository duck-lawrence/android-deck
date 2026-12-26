use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::adb;
use crate::tools;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

const TRANSFER_EVENT: &str = "transfer-progress";

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

static CHILD_PIDS: OnceLock<Mutex<HashSet<u32>>> = OnceLock::new();
static PART_FILES: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();

fn child_pids() -> &'static Mutex<HashSet<u32>> {
    CHILD_PIDS.get_or_init(|| Mutex::new(HashSet::new()))
}

fn part_files() -> &'static Mutex<HashSet<PathBuf>> {
    PART_FILES.get_or_init(|| Mutex::new(HashSet::new()))
}

fn register_child_pid(pid: u32) {
    lock(child_pids()).insert(pid);
}

fn unregister_child_pid(pid: u32) {
    lock(child_pids()).remove(&pid);
}

fn register_part_file(path: &Path) {
    lock(part_files()).insert(path.to_path_buf());
}

fn unregister_part_file(path: &Path) {
    lock(part_files()).remove(path);
}

struct ChildPidGuard(u32);

impl Drop for ChildPidGuard {
    fn drop(&mut self) {
        unregister_child_pid(self.0);
    }
}

/// RAII guard for a partial `.part` file used while pulling from the phone.
/// Removes the file and unregisters it on drop unless disarmed after rename.
struct PartFileGuard {
    path: PathBuf,
    armed: bool,
}

impl PartFileGuard {
    fn new(path: PathBuf) -> Self {
        register_part_file(&path);
        Self { path, armed: true }
    }

    fn disarm(&mut self) {
        unregister_part_file(&self.path);
        self.armed = false;
    }
}

impl Drop for PartFileGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = fs::remove_file(&self.path);
            unregister_part_file(&self.path);
        }
    }
}

#[derive(Default)]
pub struct TransferManager {
    cancels: Mutex<HashMap<String, Arc<AtomicBool>>>,
}

impl TransferManager {
    pub fn register(&self, id: &str) -> Arc<AtomicBool> {
        let flag = Arc::new(AtomicBool::new(false));
        lock(&self.cancels).insert(id.to_string(), flag.clone());
        flag
    }

    pub fn unregister(&self, id: &str) {
        lock(&self.cancels).remove(id);
    }

    pub fn cancel(&self, id: &str) -> bool {
        if let Some(flag) = lock(&self.cancels).get(id) {
            flag.store(true, Ordering::SeqCst);
            return true;
        }
        false
    }

    pub fn cancel_all(&self) {
        for flag in lock(&self.cancels).values() {
            flag.store(true, Ordering::SeqCst);
        }
    }
}

/// Force-clean app-owned transfer processes and partial local files. Called
/// during exit cleanup after transfers were cancelled.
pub fn force_cleanup() {
    let pids: Vec<u32> = lock(child_pids()).drain().collect();
    for pid in pids {
        crate::runtime::terminate_pid(pid);
    }

    let parts: Vec<PathBuf> = lock(part_files()).drain().collect();
    for path in parts {
        let _ = fs::remove_file(path);
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalItem {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageVolume {
    pub id: String,
    pub label: String,
    pub path: String,
    pub is_removable: bool,
}

fn parse_sm_volume_ids(output: &str) -> Vec<String> {
    let mut ids = Vec::new();
    for line in output.lines() {
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() < 3 || !parts[0].starts_with("public:") {
            continue;
        }
        if parts[1] != "mounted" {
            continue;
        }
        let id = parts[parts.len() - 1].trim();
        if id.is_empty()
            || id == "null"
            || id == "emulated"
            || id.starts_with("emulated")
            || id.contains('/')
        {
            continue;
        }
        if !ids.iter().any(|existing| existing == id) {
            ids.push(id.to_string());
        }
    }
    ids
}

fn parse_storage_dir_names(output: &str) -> Vec<String> {
    let mut names = Vec::new();
    for line in output.lines() {
        let name = line.trim().trim_end_matches('\r');
        if name.is_empty()
            || name == "."
            || name == ".."
            || name.contains('/')
            || name.contains(' ')
            || matches!(name, "emulated" | "self" | "sdcard" | "sdcard0")
        {
            continue;
        }
        if !names.iter().any(|existing| existing == name) {
            names.push(name.to_string());
        }
    }
    names
}

/// Detect internal storage plus mounted removable volumes (SD card / USB OTG).
pub fn list_storage_volumes(adb: &str, serial: &str) -> Result<Vec<StorageVolume>, String> {
    let mut volumes = vec![StorageVolume {
        id: "internal".to_string(),
        label: "Internal storage".to_string(),
        path: "/sdcard".to_string(),
        is_removable: false,
    }];

    let mut external_ids = Vec::new();
    if let Ok(output) = adb::run(adb, &["-s", serial, "shell", "sm list-volumes public"]) {
        for id in parse_sm_volume_ids(&output) {
            if !external_ids.iter().any(|existing| existing == &id) {
                external_ids.push(id);
            }
        }
    }
    if let Ok(output) = adb::run(adb, &["-s", serial, "shell", "ls -1 /storage"]) {
        for id in parse_storage_dir_names(&output) {
            if !external_ids.iter().any(|existing| existing == &id) {
                external_ids.push(id);
            }
        }
    }

    external_ids.sort_by(|a, b| a.to_lowercase().cmp(&b.to_lowercase()));
    for id in external_ids {
        volumes.push(StorageVolume {
            label: id.clone(),
            path: format!("/storage/{id}"),
            id,
            is_removable: true,
        });
    }
    Ok(volumes)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferProgress {
    pub id: String,
    pub status: String,
    pub bytes_done: u64,
    pub bytes_total: u64,
    pub files_done: u32,
    pub files_total: u32,
    pub current_file: Option<String>,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferOutcome {
    pub status: String,
    pub bytes_done: u64,
    pub bytes_total: u64,
    pub files_done: u32,
    pub files_total: u32,
    pub message: Option<String>,
    pub local_dir: Option<String>,
}

/* ---------------------- Local helpers ---------------------- */

pub fn inspect_local_paths(paths: &[String]) -> Result<Vec<LocalItem>, String> {
    let mut items = Vec::new();
    for raw in paths {
        let path = PathBuf::from(raw);
        let meta = fs::symlink_metadata(&path).map_err(|e| format!("Cannot access {raw}: {e}"))?;
        let is_dir = meta.is_dir();
        let size = if is_dir { dir_size(&path)? } else { meta.len() };
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| raw.clone());
        items.push(LocalItem {
            name,
            path: raw.clone(),
            is_dir,
            size,
        });
    }
    Ok(items)
}

const MAX_LOCAL_SCAN_ENTRIES: usize = 200_000;

fn dir_size(dir: &Path) -> Result<u64, String> {
    let mut total = 0u64;
    let mut stack = vec![dir.to_path_buf()];
    let mut seen = 0usize;

    while let Some(current) = stack.pop() {
        let entries = fs::read_dir(&current)
            .map_err(|e| format!("Cannot read {}: {e}", current.display()))?;
        for entry in entries {
            let entry = entry.map_err(|e| e.to_string())?;
            seen += 1;
            if seen > MAX_LOCAL_SCAN_ENTRIES {
                return Err(format!(
                    "Folder is too large to inspect (more than {MAX_LOCAL_SCAN_ENTRIES} entries)"
                ));
            }
            let ft = entry.file_type().map_err(|e| e.to_string())?;
            if ft.is_dir() {
                stack.push(entry.path());
            } else if ft.is_file() {
                if let Ok(meta) = entry.metadata() {
                    total = total.saturating_add(meta.len());
                }
            }
        }
    }
    Ok(total)
}

/* ---------------------- Remote path helpers ---------------------- */

fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn join_remote(dir: &str, name: &str) -> String {
    let base = dir.trim_end_matches('/');
    if base.is_empty() {
        format!("/{name}")
    } else {
        format!("{base}/{name}")
    }
}

fn normalize_remote_dir(path: &str) -> Result<String, String> {
    let trimmed = path.trim();
    if trimmed.contains('\0') {
        return Err("Invalid phone path".to_string());
    }
    if trimmed.is_empty() {
        return Ok("/sdcard".to_string());
    }
    let mut value = if trimmed.starts_with('/') {
        trimmed.to_string()
    } else {
        format!("/sdcard/{}", trimmed.trim_start_matches('/'))
    };
    while value.len() > 1 && value.ends_with('/') {
        value.pop();
    }
    Ok(value)
}

fn normalize_remote_path(path: &str) -> Result<String, String> {
    let value = normalize_remote_dir(path)?;
    if value == "/" {
        return Err("Cannot copy the filesystem root".to_string());
    }
    Ok(value)
}

fn remote_basename(path: &str) -> Option<String> {
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() || trimmed == "/" {
        return None;
    }
    let name = trimmed.rsplit('/').next()?;
    if name.is_empty() {
        None
    } else {
        Some(name.to_string())
    }
}

/* ---------------------- Remote listing ---------------------- */

fn parse_remote_entries(output: &str, dir: &str) -> Vec<RemoteEntry> {
    let mut entries = Vec::new();
    for line in output.lines() {
        let line = line.trim_end_matches('\r');
        if line.trim().is_empty() {
            continue;
        }
        let mut parts = line.splitn(3, '|');
        let kind = parts.next().unwrap_or("");
        let size = parts
            .next()
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(0);
        let raw_name = parts.next().unwrap_or("");
        let name = raw_name.strip_prefix("./").unwrap_or(raw_name).to_string();
        if name.is_empty() || name == "." || name == ".." {
            continue;
        }
        let is_dir = kind == "directory";
        entries.push(RemoteEntry {
            path: join_remote(dir, &name),
            name,
            is_dir,
            size: if is_dir { 0 } else { size },
        });
    }
    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    entries
}

pub fn list_remote_dir(adb: &str, serial: &str, path: &str) -> Result<Vec<RemoteEntry>, String> {
    let dir = normalize_remote_dir(path)?;
    let command = format!(
        "cd {} && for f in * .[!.]* ..?*; do if [ -e \"$f\" ] || [ -L \"$f\" ]; then stat -c '%F|%s|%n' \"./$f\"; fi; done",
        shell_quote(&dir)
    );
    let output = adb::run(adb, &["-s", serial, "shell", &command])?;
    Ok(parse_remote_entries(&output, &dir))
}

fn remote_file_size(adb: &str, serial: &str, path: &str) -> Option<u64> {
    let command = format!("stat -c '%s' {}", shell_quote(path));
    adb::run(adb, &["-s", serial, "shell", &command])
        .ok()?
        .trim()
        .parse::<u64>()
        .ok()
}

fn remote_is_dir(adb: &str, serial: &str, path: &str) -> Option<bool> {
    let command = format!("stat -c '%F' {}", shell_quote(path));
    let output = adb::run(adb, &["-s", serial, "shell", &command]).ok()?;
    Some(output.trim() == "directory")
}

fn remote_mkdir(adb: &str, serial: &str, path: &str) -> Result<(), String> {
    let command = format!("mkdir -p {}", shell_quote(path));
    adb::run(adb, &["-s", serial, "shell", &command])
        .map(|_| ())
        .map_err(|e| format!("Could not create folder on phone ({path}): {e}"))
}

fn remote_remove_file(adb: &str, serial: &str, path: &str) -> Result<(), String> {
    let command = format!("rm -f {}", shell_quote(path));
    adb::run(adb, &["-s", serial, "shell", &command])
        .map(|_| ())
        .map_err(|e| format!("Could not remove partial file on phone: {e}"))
}

/* ---------------------- Process helpers ---------------------- */

fn temp_path(tag: &str) -> PathBuf {
    let n = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    std::env::temp_dir().join(format!(
        "android-deck-transfer-{}-{}-{}-{}.tmp",
        std::process::id(),
        tag,
        n,
        nanos
    ))
}

enum CmdOutcome {
    Done(ExitStatus, String, String),
    Cancelled,
}

fn run_adb_with_cancel(
    adb: &str,
    args: &[String],
    cancel: &AtomicBool,
    mut tick: impl FnMut(),
) -> Result<CmdOutcome, String> {
    let stdout_path = temp_path("out");
    let stderr_path = temp_path("err");

    let stdout_file =
        File::create(&stdout_path).map_err(|e| format!("Could not create a temp file: {e}"))?;
    let stderr_file =
        File::create(&stderr_path).map_err(|e| format!("Could not create a temp file: {e}"))?;

    let mut cmd = Command::new(adb);
    cmd.env("ANDROID_ADB_SERVER_PORT", tools::ADB_SERVER_PORT);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::from(stdout_file))
        .stderr(Stdio::from(stderr_file));
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(e) => {
            let _ = fs::remove_file(&stdout_path);
            let _ = fs::remove_file(&stderr_path);
            return Err(format!("Could not run adb (\"{adb}\"): {e}"));
        }
    };
    let pid = child.id();
    register_child_pid(pid);
    let _pid_guard = ChildPidGuard(pid);

    let mut status: Option<ExitStatus> = None;
    let mut cancelled = false;

    loop {
        match child.try_wait() {
            Ok(Some(done)) => {
                status = Some(done);
                break;
            }
            Ok(None) => {}
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = fs::remove_file(&stdout_path);
                let _ = fs::remove_file(&stderr_path);
                return Err(format!("Could not wait for adb: {e}"));
            }
        }

        if cancel.load(Ordering::SeqCst) {
            let _ = child.kill();
            let _ = child.wait();
            cancelled = true;
            break;
        }

        tick();
        thread::sleep(Duration::from_millis(80));
    }

    let stdout = fs::read_to_string(&stdout_path)
        .unwrap_or_default()
        .trim()
        .to_string();
    let stderr = fs::read_to_string(&stderr_path)
        .unwrap_or_default()
        .trim()
        .to_string();
    let _ = fs::remove_file(&stdout_path);
    let _ = fs::remove_file(&stderr_path);

    if cancelled {
        Ok(CmdOutcome::Cancelled)
    } else {
        Ok(CmdOutcome::Done(status.unwrap_or_default(), stdout, stderr))
    }
}

fn emit_progress(
    app: &AppHandle,
    id: &str,
    status: &str,
    bytes_done: u64,
    bytes_total: u64,
    files_done: u32,
    files_total: u32,
    current_file: Option<&str>,
    message: Option<&str>,
) {
    let _ = app.emit(
        TRANSFER_EVENT,
        TransferProgress {
            id: id.to_string(),
            status: status.to_string(),
            bytes_done,
            bytes_total,
            files_done,
            files_total,
            current_file: current_file.map(str::to_string),
            message: message.map(str::to_string),
        },
    );
}

fn cancelled_outcome(
    app: &AppHandle,
    id: &str,
    bytes_done: u64,
    bytes_total: u64,
    files_done: u32,
    files_total: u32,
    message: Option<String>,
) -> TransferOutcome {
    emit_progress(
        app,
        id,
        "cancelled",
        bytes_done,
        bytes_total,
        files_done,
        files_total,
        None,
        message.as_deref(),
    );
    TransferOutcome {
        status: "cancelled".to_string(),
        bytes_done,
        bytes_total,
        files_done,
        files_total,
        message,
        local_dir: None,
    }
}

/* ---------------------- Push (PC -> phone) ---------------------- */

struct PushFile {
    local: PathBuf,
    remote: String,
    size: u64,
}

struct PushPlan {
    dirs: Vec<String>,
    files: Vec<PushFile>,
    total_bytes: u64,
}

fn collect_push_dir(
    local_dir: &Path,
    remote_dir: &str,
    plan: &mut PushPlan,
    cancel: &AtomicBool,
) -> Result<(), String> {
    let mut stack = vec![(local_dir.to_path_buf(), remote_dir.to_string())];

    while let Some((current_dir, current_remote)) = stack.pop() {
        if cancel.load(Ordering::SeqCst) {
            return Ok(());
        }
        let mut entries: Vec<_> = fs::read_dir(&current_dir)
            .map_err(|e| format!("Cannot read {}: {e}", current_dir.display()))?
            .filter_map(Result::ok)
            .collect();
        entries.sort_by_key(|e| e.file_name().to_string_lossy().to_lowercase());

        for entry in entries {
            if cancel.load(Ordering::SeqCst) {
                return Ok(());
            }
            let ft = entry.file_type().map_err(|e| e.to_string())?;
            let name = entry.file_name().to_string_lossy().into_owned();
            let remote = join_remote(&current_remote, &name);
            if ft.is_dir() {
                plan.dirs.push(remote.clone());
                stack.push((entry.path(), remote));
            } else if ft.is_file() {
                let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
                plan.total_bytes = plan.total_bytes.saturating_add(size);
                plan.files.push(PushFile {
                    local: entry.path(),
                    remote,
                    size,
                });
            }
        }
    }
    Ok(())
}

fn plan_push(
    local_paths: &[String],
    remote_dir: &str,
    cancel: &AtomicBool,
) -> Result<Option<PushPlan>, String> {
    let remote_dir = normalize_remote_dir(remote_dir)?;
    let mut plan = PushPlan {
        dirs: vec![remote_dir.clone()],
        files: Vec::new(),
        total_bytes: 0,
    };

    for raw in local_paths {
        if cancel.load(Ordering::SeqCst) {
            return Ok(None);
        }
        let path = PathBuf::from(raw);
        let meta = fs::symlink_metadata(&path).map_err(|e| format!("Cannot access {raw}: {e}"))?;
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .ok_or_else(|| format!("Invalid path: {raw}"))?;
        let remote = join_remote(&remote_dir, &name);
        if meta.is_dir() {
            plan.dirs.push(remote.clone());
            collect_push_dir(&path, &remote, &mut plan, cancel)?;
            if cancel.load(Ordering::SeqCst) {
                return Ok(None);
            }
        } else if meta.is_file() {
            let size = meta.len();
            plan.total_bytes = plan.total_bytes.saturating_add(size);
            plan.files.push(PushFile {
                local: path,
                remote,
                size,
            });
        } else {
            return Err(format!("Unsupported file type: {raw}"));
        }
    }

    plan.dirs.sort();
    plan.dirs.dedup();
    Ok(Some(plan))
}

pub fn push(
    app: &AppHandle,
    id: &str,
    adb: &str,
    serial: &str,
    local_paths: &[String],
    remote_dir: &str,
    cancel: &AtomicBool,
) -> Result<TransferOutcome, String> {
    emit_progress(app, id, "preparing", 0, 0, 0, 0, None, None);
    let Some(plan) = plan_push(local_paths, remote_dir, cancel)? else {
        return Ok(cancelled_outcome(app, id, 0, 0, 0, 0, None));
    };

    let total = plan.total_bytes;
    let files_total = plan.files.len() as u32;
    emit_progress(app, id, "preparing", 0, total, 0, files_total, None, None);

    for dir in &plan.dirs {
        if cancel.load(Ordering::SeqCst) {
            return Ok(cancelled_outcome(app, id, 0, total, 0, files_total, None));
        }
        remote_mkdir(adb, serial, dir)?;
    }

    let mut done_bytes = 0u64;
    let mut files_done = 0u32;

    for file in &plan.files {
        if cancel.load(Ordering::SeqCst) {
            return Ok(cancelled_outcome(
                app,
                id,
                done_bytes,
                total,
                files_done,
                files_total,
                None,
            ));
        }

        let current_name = file
            .local
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| file.remote.clone());

        emit_progress(
            app,
            id,
            "transferring",
            done_bytes,
            total,
            files_done,
            files_total,
            Some(&current_name),
            None,
        );
        let mut last_emit = Instant::now();

        let args = vec![
            "-s".to_string(),
            serial.to_string(),
            "push".to_string(),
            file.local.to_string_lossy().into_owned(),
            file.remote.clone(),
        ];
        let poll_remote = file.size >= 512 * 1024;
        let mut file_bytes = 0u64;
        let mut last_poll = Instant::now();

        let outcome = run_adb_with_cancel(adb, &args, cancel, || {
            if poll_remote && last_poll.elapsed() >= Duration::from_millis(250) {
                last_poll = Instant::now();
                if let Some(size) = remote_file_size(adb, serial, &file.remote) {
                    file_bytes = file_bytes.max(size.min(file.size));
                }
                if last_emit.elapsed() >= Duration::from_millis(200) {
                    emit_progress(
                        app,
                        id,
                        "transferring",
                        done_bytes + file_bytes,
                        total,
                        files_done,
                        files_total,
                        Some(&current_name),
                        None,
                    );
                    last_emit = Instant::now();
                }
            }
        })?;

        match outcome {
            CmdOutcome::Cancelled => {
                let cleanup_error = remote_remove_file(adb, serial, &file.remote).err();
                let message = cleanup_error.map(|e| {
                    format!("Cancelled, but could not remove the partial file on the phone: {e}")
                });
                return Ok(cancelled_outcome(
                    app,
                    id,
                    done_bytes,
                    total,
                    files_done,
                    files_total,
                    message,
                ));
            }
            CmdOutcome::Done(status, stdout, stderr) => {
                if !status.success() {
                    let msg = if stderr.is_empty() { stdout } else { stderr };
                    return Err(if msg.trim().is_empty() {
                        format!("adb push failed for {current_name}")
                    } else {
                        msg
                    });
                }
                done_bytes = (done_bytes + file.size).min(total);
                files_done += 1;
                emit_progress(
                    app,
                    id,
                    "transferring",
                    done_bytes,
                    total,
                    files_done,
                    files_total,
                    Some(&current_name),
                    None,
                );
            }
        }
    }

    emit_progress(
        app,
        id,
        "done",
        total,
        total,
        files_total,
        files_total,
        None,
        None,
    );
    Ok(TransferOutcome {
        status: "done".to_string(),
        bytes_done: total,
        bytes_total: total,
        files_done: files_total,
        files_total,
        message: None,
        local_dir: None,
    })
}

/* ---------------------- Pull (phone -> PC) ---------------------- */

struct PullFile {
    remote: String,
    local: PathBuf,
    size: u64,
}

struct PullPlan {
    dirs: Vec<PathBuf>,
    files: Vec<PullFile>,
    total_bytes: u64,
}

fn collect_pull_dir(
    adb: &str,
    serial: &str,
    remote_dir: &str,
    local_dir: &Path,
    plan: &mut PullPlan,
    cancel: &AtomicBool,
    max_entries: usize,
) -> Result<(), String> {
    let mut stack = vec![(remote_dir.to_string(), local_dir.to_path_buf())];
    let mut seen = 0usize;

    while let Some((current_remote, current_local)) = stack.pop() {
        if cancel.load(Ordering::SeqCst) {
            return Ok(());
        }
        let entries = list_remote_dir(adb, serial, &current_remote)?;
        for entry in entries {
            if cancel.load(Ordering::SeqCst) {
                return Ok(());
            }
            seen += 1;
            if seen > max_entries {
                return Err(format!(
                    "Phone folder is too large to copy (more than {max_entries} entries)"
                ));
            }
            let local = current_local.join(&entry.name);
            if entry.is_dir {
                plan.dirs.push(local.clone());
                stack.push((entry.path, local));
            } else {
                plan.total_bytes = plan.total_bytes.saturating_add(entry.size);
                plan.files.push(PullFile {
                    remote: entry.path,
                    local,
                    size: entry.size,
                });
            }
        }
    }
    Ok(())
}

fn plan_pull(
    adb: &str,
    serial: &str,
    remote_paths: &[String],
    local_dir: &Path,
    cancel: &AtomicBool,
) -> Result<Option<PullPlan>, String> {
    let mut plan = PullPlan {
        dirs: vec![local_dir.to_path_buf()],
        files: Vec::new(),
        total_bytes: 0,
    };

    for raw in remote_paths {
        if cancel.load(Ordering::SeqCst) {
            return Ok(None);
        }
        let remote = normalize_remote_path(raw)?;
        let name =
            remote_basename(&remote).ok_or_else(|| "Cannot copy this phone folder".to_string())?;
        let is_dir = remote_is_dir(adb, serial, &remote)
            .ok_or_else(|| format!("Cannot access phone path: {remote}"))?;
        let local = local_dir.join(&name);
        if is_dir {
            plan.dirs.push(local.clone());
            collect_pull_dir(
                adb,
                serial,
                &remote,
                &local,
                &mut plan,
                cancel,
                MAX_LOCAL_SCAN_ENTRIES,
            )?;
            if cancel.load(Ordering::SeqCst) {
                return Ok(None);
            }
        } else {
            let size = remote_file_size(adb, serial, &remote).unwrap_or(0);
            plan.total_bytes = plan.total_bytes.saturating_add(size);
            plan.files.push(PullFile {
                remote,
                local,
                size,
            });
        }
    }

    plan.dirs.sort();
    plan.dirs.dedup();
    Ok(Some(plan))
}

fn temp_local_path(final_path: &Path, id: &str) -> PathBuf {
    let safe_id: String = id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .collect();
    let mut value = final_path.as_os_str().to_os_string();
    value.push(format!(".{safe_id}.part"));
    PathBuf::from(value)
}

pub fn pull(
    app: &AppHandle,
    id: &str,
    adb: &str,
    serial: &str,
    remote_paths: &[String],
    local_dir: &str,
    cancel: &AtomicBool,
) -> Result<TransferOutcome, String> {
    let local_root = PathBuf::from(local_dir);
    fs::create_dir_all(&local_root)
        .map_err(|e| format!("Could not create destination folder: {e}"))?;

    emit_progress(app, id, "preparing", 0, 0, 0, 0, None, None);
    let Some(plan) = plan_pull(adb, serial, remote_paths, &local_root, cancel)? else {
        return Ok(cancelled_outcome(app, id, 0, 0, 0, 0, None));
    };

    let total = plan.total_bytes;
    let files_total = plan.files.len() as u32;
    emit_progress(app, id, "preparing", 0, total, 0, files_total, None, None);

    for dir in &plan.dirs {
        fs::create_dir_all(dir).map_err(|e| format!("Could not create {}: {e}", dir.display()))?;
    }

    let mut done_bytes = 0u64;
    let mut files_done = 0u32;

    for file in &plan.files {
        if cancel.load(Ordering::SeqCst) {
            return Ok(cancelled_outcome(
                app,
                id,
                done_bytes,
                total,
                files_done,
                files_total,
                None,
            ));
        }

        if let Some(parent) = file.local.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Could not create {}: {e}", parent.display()))?;
        }

        let temp = temp_local_path(&file.local, id);
        let _ = fs::remove_file(&temp);
        let mut part_guard = PartFileGuard::new(temp.clone());
        let current_name = file
            .local
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| file.remote.clone());

        emit_progress(
            app,
            id,
            "transferring",
            done_bytes,
            total,
            files_done,
            files_total,
            Some(&current_name),
            None,
        );
        let mut last_emit = Instant::now();

        let args = vec![
            "-s".to_string(),
            serial.to_string(),
            "pull".to_string(),
            "-a".to_string(),
            file.remote.clone(),
            temp.to_string_lossy().into_owned(),
        ];
        let mut file_bytes = 0u64;
        let mut last_poll = Instant::now();

        let outcome = run_adb_with_cancel(adb, &args, cancel, || {
            if last_poll.elapsed() >= Duration::from_millis(200) {
                last_poll = Instant::now();
                if let Ok(meta) = fs::metadata(&temp) {
                    file_bytes = file_bytes.max(meta.len().min(file.size));
                }
                if last_emit.elapsed() >= Duration::from_millis(200) {
                    emit_progress(
                        app,
                        id,
                        "transferring",
                        done_bytes + file_bytes,
                        total,
                        files_done,
                        files_total,
                        Some(&current_name),
                        None,
                    );
                    last_emit = Instant::now();
                }
            }
        })?;

        match outcome {
            CmdOutcome::Cancelled => {
                return Ok(cancelled_outcome(
                    app,
                    id,
                    done_bytes,
                    total,
                    files_done,
                    files_total,
                    None,
                ));
            }
            CmdOutcome::Done(status, stdout, stderr) => {
                if !status.success() {
                    let msg = if stderr.is_empty() { stdout } else { stderr };
                    return Err(if msg.trim().is_empty() {
                        format!("adb pull failed for {current_name}")
                    } else {
                        msg
                    });
                }
                if file.local.exists() {
                    fs::remove_file(&file.local).map_err(|e| {
                        format!("Could not overwrite {}: {e}", file.local.display())
                    })?;
                }
                fs::rename(&temp, &file.local)
                    .map_err(|e| format!("Could not save {}: {e}", file.local.display()))?;
                part_guard.disarm();
                done_bytes = (done_bytes + file.size).min(total);
                files_done += 1;
                emit_progress(
                    app,
                    id,
                    "transferring",
                    done_bytes,
                    total,
                    files_done,
                    files_total,
                    Some(&current_name),
                    None,
                );
            }
        }
    }

    emit_progress(
        app,
        id,
        "done",
        total,
        total,
        files_total,
        files_total,
        None,
        None,
    );
    Ok(TransferOutcome {
        status: "done".to_string(),
        bytes_done: total,
        bytes_total: total,
        files_done: files_total,
        files_total,
        message: None,
        local_dir: Some(local_root.to_string_lossy().into_owned()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quotes_shell_paths() {
        assert_eq!(
            shell_quote("/sdcard/My Photo.jpg"),
            "'/sdcard/My Photo.jpg'"
        );
        assert_eq!(shell_quote("/sdcard/it's.txt"), "'/sdcard/it'\\''s.txt'");
    }

    #[test]
    fn joins_and_normalizes_remote_paths() {
        assert_eq!(
            join_remote("/sdcard/Download", "a b.txt"),
            "/sdcard/Download/a b.txt"
        );
        assert_eq!(join_remote("/", "x"), "/x");
        assert_eq!(normalize_remote_dir("").unwrap(), "/sdcard");
        assert_eq!(
            normalize_remote_dir("Download/").unwrap(),
            "/sdcard/Download"
        );
        assert_eq!(normalize_remote_dir("/sdcard//").unwrap(), "/sdcard");
        assert_eq!(
            remote_basename("/sdcard/Download/a.jpg").as_deref(),
            Some("a.jpg")
        );
        assert!(remote_basename("/").is_none());
    }

    #[test]
    fn parses_sm_volumes_and_storage_dirs() {
        let sm = "private:179,0 mounted private_id\npublic:179,1 mounted 1A2B-3C4D\npublic:179,2 unmounted null\nemulated;0 mounted null\n";
        let ids = parse_sm_volume_ids(sm);
        assert_eq!(ids, vec!["1A2B-3C4D"]);

        let dirs = parse_storage_dir_names("emulated\nself\n1A2B-3C4D\nsdcard0\nsdcard1\n");
        assert_eq!(dirs, vec!["1A2B-3C4D", "sdcard1"]);
    }

    #[test]
    fn parses_stat_output_with_spaces() {
        let output = "directory|4096|./Download\nregular file|12345|./My Photo.jpg\nsymbolic link|10|./link name\n";
        let entries = parse_remote_entries(output, "/sdcard");
        assert_eq!(entries.len(), 3);

        let folder = entries.iter().find(|e| e.name == "Download").unwrap();
        assert!(folder.is_dir);
        assert_eq!(folder.path, "/sdcard/Download");

        let photo = entries.iter().find(|e| e.name == "My Photo.jpg").unwrap();
        assert_eq!(photo.size, 12345);
        assert!(!photo.is_dir);

        let link = entries.iter().find(|e| e.name == "link name").unwrap();
        assert!(!link.is_dir);
    }
}
