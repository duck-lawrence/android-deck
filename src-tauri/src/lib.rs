mod adb;
mod commands;
mod config;
mod detect;
mod models;
mod runtime;
mod scrcpy;
mod tools;
mod transfer;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    runtime::install_panic_hook();
    runtime::log("app starting");
    runtime::init_job_object();

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(transfer::TransferManager::default())
        .setup(|app| {
            runtime::log("app setup");
            runtime::spawn_loading_watchdog(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::finish_loading,
            commands::get_settings,
            commands::save_settings,
            commands::list_devices,
            commands::save_device,
            commands::delete_device,
            commands::list_connected,
            commands::adb_pair,
            commands::adb_connect,
            commands::adb_disconnect,
            commands::adb_reconnect,
            commands::adb_rescan,
            commands::adb_kill_server,
            commands::launch_scrcpy,
            commands::check_tools,
            commands::get_bundled_tools,
            commands::detect_tools,
            commands::pick_tool_file,
            commands::pick_local_files,
            commands::pick_local_folder,
            commands::inspect_local_paths,
            commands::phone_list_dir,
            commands::list_storage_volumes,
            commands::transfer_push,
            commands::transfer_pull,
            commands::cancel_transfer,
            commands::open_local_folder,
        ]);

    let app = match builder.build(tauri::generate_context!()) {
        Ok(app) => app,
        Err(err) => {
            runtime::log(&format!("failed to build app: {err}"));
            runtime::show_fatal_error(&format!("Android Deck could not start:\n{err}"));
            return;
        }
    };

    app.run(|handle, event| match event {
        tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit => {
            runtime::exit_cleanup(handle);
        }
        _ => {}
    });
}
