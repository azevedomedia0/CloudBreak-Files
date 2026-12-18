pub mod blocking;
pub mod cloud_http;
pub mod crash_log;
pub mod cloud_oauth;
pub mod cloud_transfer;
pub mod commands;
pub mod credentials_store;
pub mod crypto;
pub mod vault_keyring;
pub mod jobs;
pub mod local_fs;
pub mod mega;
pub mod macos_full_disk_access;
#[cfg(target_os = "macos")]
pub mod macos_local_network;
pub mod mounted_volumes;
pub mod onboarding;
pub mod media;
pub mod preview;
pub mod p2p;
pub mod system_search;
pub mod selftest;
pub mod storage;
pub mod terminal;
pub mod tray;
pub mod vault_store;

use commands::{AppState, VaultState};
use tauri::Manager;
use local_fs::LocalRoots;
use p2p::P2pState;
use std::sync::Mutex;
use storage::StorageManager;
use terminal::TerminalState;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(AppState {
            storage: Mutex::new(StorageManager::new()),
            vault: Mutex::new(VaultState::default()),
        })
        .manage(P2pState::default())
        .manage(jobs::Jobs::default())
        .manage(TerminalState::default())
        .manage(cloud_http::CloudHosts::default())
        .manage(LocalRoots::default())
        .manage(cloud_oauth::OAuthState::default())
        .manage(cloud_transfer::TransferState::default())
        .setup(|app| {
            crash_log::install(app.handle());
            local_fs::restore_roots(app.handle(), &app.state::<LocalRoots>());
            // Build the tray after the event loop starts so the main window can appear first.
            #[cfg(desktop)]
            {
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                    let for_tray = handle.clone();
                    let _ = handle.run_on_main_thread(move || {
                        if let Err(err) = tray::build_tray(&for_tray) {
                            eprintln!("tray icon failed: {err}");
                        }
                    });
                });
            }
            // The macOS permission prompts wait for the welcome screen; returning users get them at launch.
            if onboarding::is_done(app.handle()) {
                onboarding::start_permission_nudges(app.handle().clone());
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            crash_log::reveal_logs,
            jobs::job_cancel,
            onboarding::onboarding_status,
            onboarding::onboarding_complete,
            commands::encrypt_data,
            commands::decrypt_data,
            commands::encrypt_session_data,
            commands::decrypt_session_data,
            commands::encrypt_session_file,
            commands::decrypt_session_file,
            commands::compute_sha256_checksum,
            commands::get_storage_overview,
            commands::list_cloud_accounts,
            commands::unlock_sovereign_vault,
            commands::vault_change_passphrase,
            commands::vault_recovery_key,
            commands::vault_recover,
            commands::lock_sovereign_vault,
            commands::check_vault_status,
            commands::process_photo_render,
            commands::ffmpeg_status,
            commands::trim_video_stream,
            commands::media_stage_temp,
            commands::media_read_temp,
            commands::media_cleanup_temp,
            cloud_http::cloud_http,
            cloud_http::cloud_approve_host,
            cloud_oauth::cloud_oauth_providers,
            cloud_oauth::cloud_oauth_connect,
            cloud_oauth::cloud_oauth_cancel,
            cloud_oauth::cloud_oauth_save_client,
            mega::mega_sign_in,
            mega::mega_test,
            mega::mega_resume,
            mega::mega_resume_test,
            cloud_transfer::cloud_http_chunk,
            cloud_transfer::cloud_http_download,
            cloud_transfer::cloud_transfer_cancel,
            credentials_store::credentials_list,
            credentials_store::credentials_get,
            credentials_store::credentials_save,
            credentials_store::credentials_remove,
            credentials_store::credentials_has,
            credentials_store::credentials_keychain_available,
            credentials_store::credentials_import_map,
            selftest::selftest_dir,
            selftest::selftest_make_fixtures,
            selftest::selftest_allow_folder,
            selftest::selftest_read_app_file,
            selftest::selftest_app_data_dir,
            selftest::selftest_finish,
            selftest::selftest_window_buttons,
            local_fs::local_pick_folder,
            local_fs::local_pick_save_folder,
            local_fs::local_trash_file,
            local_fs::local_save_from_temp,
            local_fs::local_list_folders,
            local_fs::local_remember_folder,
            local_fs::local_ensure_standard_folders,
            local_fs::local_forget_folder,
            local_fs::local_scan_folder,
            local_fs::local_read_file,
            local_fs::local_write_file,
            local_fs::local_write_text,
            local_fs::local_rename_file,
            preview::local_file_thumbnail,
            preview::local_file_raster,
            preview::local_open_with_default,
            system_search::system_search,
            system_search::system_search_clear,
            mounted_volumes::list_sidebar_volumes,
            mounted_volumes::probe_network_server,
            mounted_volumes::open_network_share,
            mounted_volumes::eject_volume,
            macos_full_disk_access::macos_full_disk_access_status,
            macos_full_disk_access::macos_request_full_disk_access,
            p2p::commands::p2p_get_identity,
            p2p::commands::p2p_create_library,
            p2p::commands::p2p_accept_invite,
            p2p::commands::p2p_export_invite,
            p2p::commands::p2p_list_libraries,
            p2p::commands::p2p_start_seeding,
            p2p::commands::p2p_swarm_status,
            p2p::commands::p2p_read_file,
            p2p::commands::p2p_stream_chunk,
            p2p::commands::p2p_materialize_file,
            p2p::commands::p2p_fetch_manifest,
            tray::tray_refresh_status,
            terminal::terminal_status,
            terminal::terminal_set_enabled,
            terminal::terminal_create,
            terminal::terminal_write,
            terminal::terminal_resize,
            terminal::terminal_kill,
        ])
        .run(tauri::generate_context!())
        .expect("error while running CloudBreak Files");
}
