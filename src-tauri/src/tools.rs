use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::models::Settings;

/// Dedicated port for the adb server managed by this app, so it never
/// conflicts with an adb server started by Android Studio or the user.
pub const ADB_SERVER_PORT: &str = "5038";

#[derive(Debug, Clone)]
pub struct ResolvedTool {
    pub path: String,
    /// "bundled", "custom" or "path"
    pub source: String,
}

#[derive(Debug, Clone)]
pub struct ResolvedTools {
    pub adb: ResolvedTool,
    pub scrcpy: ResolvedTool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BundledToolInfo {
    pub version: String,
    pub available: bool,
    pub path: String,
    pub source: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BundledToolsInfo {
    pub adb: BundledToolInfo,
    pub scrcpy: BundledToolInfo,
    pub adb_server_port: String,
}

#[derive(Debug, Default, Deserialize)]
struct Manifest {
    #[serde(default)]
    adb: ManifestTool,
    #[serde(default)]
    scrcpy: ManifestTool,
}

#[derive(Debug, Default, Deserialize)]
struct ManifestTool {
    #[serde(default)]
    version: String,
    #[serde(default)]
    source: String,
}

/// Locate the bundled tools directory. In production it lives in the Tauri
/// resource directory; during development it falls back to the resources
/// folder inside `src-tauri`.
fn bundled_root(app: &AppHandle) -> Option<PathBuf> {
    if let Ok(resource_dir) = app.path().resource_dir() {
        let candidate = resource_dir.join("tools");
        if candidate.join("adb").join("adb.exe").is_file()
            || candidate.join("scrcpy").join("scrcpy.exe").is_file()
        {
            return Some(candidate);
        }
    }

    #[cfg(debug_assertions)]
    {
        let candidate = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join("tools");
        if candidate.join("adb").join("adb.exe").is_file()
            || candidate.join("scrcpy").join("scrcpy.exe").is_file()
        {
            return Some(candidate);
        }
    }

    let _ = app;
    None
}

fn is_plain_command(value: &str, names: &[&str]) -> bool {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return true;
    }
    if trimmed.contains('\\') || trimmed.contains('/') {
        return false;
    }
    names.iter().any(|name| trimmed.eq_ignore_ascii_case(name))
}

fn clean_path(path: &Path) -> String {
    let text = path.to_string_lossy().into_owned();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = text.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        text
    }
}

fn resolve_tool(
    configured: &str,
    bundled: Option<PathBuf>,
    fallback: &str,
    plain_names: &[&str],
) -> ResolvedTool {
    let value = configured.trim();
    if !is_plain_command(value, plain_names) {
        return ResolvedTool {
            path: value.to_string(),
            source: "custom".to_string(),
        };
    }

    if let Some(path) = bundled {
        return ResolvedTool {
            path: clean_path(&path),
            source: "bundled".to_string(),
        };
    }

    ResolvedTool {
        path: fallback.to_string(),
        source: "path".to_string(),
    }
}

/// Resolve the adb and scrcpy paths to use.
///
/// Explicit custom paths win. Empty paths (and bare `adb` / `scrcpy` commands
/// left over from older configs) use the bundled copies when available, and
/// only fall back to PATH when the bundle is missing (development without
/// fetched tools).
pub fn resolve(app: &AppHandle, settings: &Settings) -> ResolvedTools {
    let root = bundled_root(app);
    let bundled_adb = root
        .as_ref()
        .map(|dir| dir.join("adb").join("adb.exe"))
        .filter(|path| path.is_file());
    let bundled_scrcpy = root
        .as_ref()
        .map(|dir| dir.join("scrcpy").join("scrcpy.exe"))
        .filter(|path| path.is_file());

    ResolvedTools {
        adb: resolve_tool(&settings.adb_path, bundled_adb, "adb", &["adb", "adb.exe"]),
        scrcpy: resolve_tool(
            &settings.scrcpy_path,
            bundled_scrcpy,
            "scrcpy",
            &["scrcpy", "scrcpy.exe"],
        ),
    }
}

fn read_manifest(root: &Path) -> Manifest {
    fs::read_to_string(root.join("manifest.json"))
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

fn info_for(path: PathBuf, manifest: &ManifestTool) -> BundledToolInfo {
    let available = path.is_file();
    BundledToolInfo {
        version: manifest.version.clone(),
        available,
        path: if available {
            clean_path(&path)
        } else {
            String::new()
        },
        source: manifest.source.clone(),
    }
}

/// Report what bundled tools are available, for the Settings page.
pub fn bundled_info(app: &AppHandle) -> BundledToolsInfo {
    let root = bundled_root(app);
    let manifest = root
        .as_ref()
        .map(|dir| read_manifest(dir))
        .unwrap_or_default();

    let adb_path = root
        .as_ref()
        .map(|dir| dir.join("adb").join("adb.exe"))
        .unwrap_or_default();
    let scrcpy_path = root
        .as_ref()
        .map(|dir| dir.join("scrcpy").join("scrcpy.exe"))
        .unwrap_or_default();

    BundledToolsInfo {
        adb: info_for(adb_path, &manifest.adb),
        scrcpy: info_for(scrcpy_path, &manifest.scrcpy),
        adb_server_port: ADB_SERVER_PORT.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_custom_over_bundled() {
        let tool = resolve_tool(
            r"C:\Tools\adb.exe",
            Some(PathBuf::from(r"C:\App\adb.exe")),
            "adb",
            &["adb", "adb.exe"],
        );
        assert_eq!(tool.source, "custom");
        assert_eq!(tool.path, r"C:\Tools\adb.exe");
    }

    #[test]
    fn resolves_empty_and_bare_to_bundled() {
        for value in ["", "  ", "adb", "ADB.EXE"] {
            let tool = resolve_tool(
                value,
                Some(PathBuf::from(r"C:\App\adb.exe")),
                "adb",
                &["adb", "adb.exe"],
            );
            assert_eq!(tool.source, "bundled", "value={value:?}");
            assert_eq!(tool.path, r"C:\App\adb.exe");
        }
    }

    #[test]
    fn resolves_bare_to_path_when_bundled_missing() {
        let tool = resolve_tool("adb", None, "adb", &["adb", "adb.exe"]);
        assert_eq!(tool.source, "path");
        assert_eq!(tool.path, "adb");
    }

    #[test]
    fn plain_but_different_name_is_custom() {
        let tool = resolve_tool(
            "myadb.exe",
            Some(PathBuf::from(r"C:\App\adb.exe")),
            "adb",
            &["adb", "adb.exe"],
        );
        assert_eq!(tool.source, "custom");
        assert_eq!(tool.path, "myadb.exe");
    }

    #[test]
    fn absolute_path_named_adb_is_custom() {
        let tool = resolve_tool(
            r"C:\Tools\adb.exe",
            Some(PathBuf::from(r"C:\App\adb.exe")),
            "adb",
            &["adb", "adb.exe"],
        );
        assert_eq!(tool.source, "custom");
    }
}
