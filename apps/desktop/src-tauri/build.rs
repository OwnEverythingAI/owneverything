fn main() {
    let attributes = tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "desktop_list_workspaces",
            "desktop_pair_workspace",
            "desktop_unpair_workspace",
            "desktop_open_workspace_window",
            "desktop_get_local_mode_status",
            "desktop_start_local_mode",
            "desktop_stop_local_mode",
            "desktop_open_local_workspace_window",
            "desktop_migrate_local_to_cloud",
            "desktop_list_granted_folders",
            "desktop_add_granted_folder",
            "desktop_remove_granted_folder",
            "desktop_probe_clis",
            "desktop_list_approvals",
            "desktop_resolve_approval",
            "desktop_list_automations",
            "desktop_list_runs",
            "desktop_set_provider_overrides",
            "desktop_open_external_url",
            "desktop_thread_rpc",
            "desktop_get_notification_prefs",
            "desktop_set_notification_prefs",
            "desktop_set_attention_badge",
            "desktop_list_byok_credentials",
            "desktop_set_byok_credential",
            "desktop_delete_byok_credential",
        ]),
    );
    tauri_build::try_build(attributes).expect("failed to run tauri-build");
}
