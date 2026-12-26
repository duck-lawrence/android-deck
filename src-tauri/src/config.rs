use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::models::{Device, Settings};

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AppConfig {
    #[serde(default)]
    pub settings: Settings,
    #[serde(default)]
    pub devices: Vec<Device>,
}

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("Could not resolve the config directory: {e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("Could not create the config directory: {e}"))?;
    Ok(dir.join("config.json"))
}

fn load_from_path(path: &Path) -> AppConfig {
    match fs::read_to_string(path) {
        Ok(text) => match serde_json::from_str::<AppConfig>(&text) {
            Ok(config) => return config,
            Err(_) => {
                // Fall back to the backup created by the last successful save.
                let backup = path.with_extension("json.bak");
                if let Ok(backup_text) = fs::read_to_string(&backup) {
                    if let Ok(config) = serde_json::from_str::<AppConfig>(&backup_text) {
                        return config;
                    }
                }
                AppConfig::default()
            }
        },
        Err(_) => AppConfig::default(),
    }
}

fn save_to_path(path: &Path, config: &AppConfig) -> Result<(), String> {
    let text = serde_json::to_string_pretty(config).map_err(|e| e.to_string())?;
    let temp_path = path.with_extension("json.tmp");

    {
        use std::io::Write;
        let mut file = fs::File::create(&temp_path)
            .map_err(|e| format!("Could not create the temporary config: {e}"))?;
        file.write_all(text.as_bytes())
            .map_err(|e| format!("Could not write the config: {e}"))?;
        let _ = file.sync_all();
    }

    if path.is_file() {
        let backup = path.with_extension("json.bak");
        let _ = fs::copy(path, &backup);
    }

    if let Err(err) = fs::rename(&temp_path, path) {
        let _ = fs::remove_file(&temp_path);
        return Err(format!("Could not replace the config: {err}"));
    }
    Ok(())
}

pub fn load(app: &AppHandle) -> AppConfig {
    config_path(app)
        .map(|path| load_from_path(&path))
        .unwrap_or_default()
}

pub fn save(app: &AppHandle, config: &AppConfig) -> Result<(), String> {
    let path = config_path(app)?;
    save_to_path(&path, config)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::Device;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "android-deck-config-test-{}-{}",
            std::process::id(),
            tag
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn atomic_save_and_backup_recovery() {
        let dir = temp_dir("recovery");
        let path = dir.join("config.json");

        let mut config = AppConfig::default();
        config.devices.push(Device {
            id: "id-1".to_string(),
            name: "Phone".to_string(),
            ip: "192.168.1.10".to_string(),
            connect_port: 5555,
            pair_ip: "192.168.1.10".to_string(),
            pair_port: Some(37000),
            scrcpy_args: Vec::new(),
        });

        save_to_path(&path, &config).unwrap();
        let first = load_from_path(&path);
        assert_eq!(first.devices.len(), 1);

        config
            .settings
            .default_scrcpy_args
            .push("--max-size".to_string());
        save_to_path(&path, &config).unwrap();

        fs::write(&path, "{ not valid json").unwrap();
        let recovered = load_from_path(&path);
        assert_eq!(recovered.devices.len(), 1);
        assert!(recovered.settings.default_scrcpy_args.is_empty());

        save_to_path(&path, &config).unwrap();
        let loaded = load_from_path(&path);
        assert_eq!(
            loaded.settings.default_scrcpy_args,
            vec!["--max-size".to_string()]
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
