#[cfg(target_os = "macos")]
use tauri::menu::AboutMetadata;
use tauri::{
  menu::{Menu, MenuItem, PredefinedMenuItem, Submenu},
  AppHandle, Manager, Runtime,
};

/// Id of the View > Reload item.
pub const RELOAD_ID: &str = "reload";
/// Ids of the View > Back and Forward items.
pub const BACK_ID: &str = "back";
pub const FORWARD_ID: &str = "forward";

pub fn on_event<R: Runtime>(app: &AppHandle<R>, id: &str) {
  match id {
    // Reload the webview, as a browser would. Handy when the app gets stuck.
    RELOAD_ID => {
      for window in app.webview_windows().values() {
        let _ = window.eval("location.reload()");
      }
    }
    // Cmd+[ and Cmd+], as in Safari and Finder: the app's own page history.
    BACK_ID | FORWARD_ID => {
      if let Some(main) = app.get_webview_window("main") {
        let step = if id == BACK_ID { "back" } else { "forward" };
        let _ = main.eval(&format!("history.{step}()"));
      }
    }
    _ => {}
  }
}

pub fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
  let edit_menu = Submenu::with_items(
    app,
    "Edit",
    true,
    &[
      &PredefinedMenuItem::undo(app, None)?,
      &PredefinedMenuItem::redo(app, None)?,
      &PredefinedMenuItem::separator(app)?,
      &PredefinedMenuItem::cut(app, None)?,
      &PredefinedMenuItem::copy(app, None)?,
      &PredefinedMenuItem::paste(app, None)?,
      &PredefinedMenuItem::select_all(app, None)?,
    ],
  )?;

  // Close Window (Cmd+W) closes the window, which on macOS only hides it (see
  // `run` in lib.rs). Quit stays in the app menu.
  let file_menu = Submenu::with_items(
    app,
    "File",
    true,
    &[&PredefinedMenuItem::close_window(app, None)?],
  )?;

  let view_menu = Submenu::with_items(
    app,
    "View",
    true,
    &[
      &MenuItem::with_id(app, BACK_ID, "Back", true, Some("CmdOrCtrl+["))?,
      &MenuItem::with_id(app, FORWARD_ID, "Forward", true, Some("CmdOrCtrl+]"))?,
      &PredefinedMenuItem::separator(app)?,
      &MenuItem::with_id(app, RELOAD_ID, "Reload", true, Some("CmdOrCtrl+R"))?,
      &PredefinedMenuItem::fullscreen(app, None)?,
    ],
  )?;

  let window_menu = Submenu::with_items(
    app,
    "Window",
    true,
    &[
      &PredefinedMenuItem::minimize(app, None)?,
      &PredefinedMenuItem::maximize(app, None)?,
    ],
  )?;

  #[cfg(target_os = "macos")]
  {
    let about = PredefinedMenuItem::about(
      app,
      None,
      Some(AboutMetadata {
        name: Some("atomic.place".into()),
        authors: Some(vec!["Joep Meindertsma".into()]),
        copyright: Some("MIT License".into()),
        license: Some("MIT".into()),
        website: Some("https://atomic.place".into()),
        ..Default::default()
      }),
    )?;
    let app_menu = Submenu::with_items(
      app,
      "atomic.place",
      true,
      &[
        &about,
        &PredefinedMenuItem::separator(app)?,
        &PredefinedMenuItem::hide(app, None)?,
        &PredefinedMenuItem::hide_others(app, None)?,
        &PredefinedMenuItem::show_all(app, None)?,
        &PredefinedMenuItem::separator(app)?,
        &PredefinedMenuItem::quit(app, None)?,
      ],
    )?;
    return Menu::with_items(
      app,
      &[&app_menu, &file_menu, &edit_menu, &view_menu, &window_menu],
    );
  }

  #[cfg(not(target_os = "macos"))]
  Menu::with_items(app, &[&file_menu, &edit_menu, &view_menu, &window_menu])
}
