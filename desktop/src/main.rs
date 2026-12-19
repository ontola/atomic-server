// Without this Windows opens a terminal next to the app. Debug builds keep it
// for their log.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
  atomic_server_tauri::run();
}
