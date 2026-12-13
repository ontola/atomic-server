use crate::launcher;
use tauri::{
  menu::{Menu, MenuItem, PredefinedMenuItem, Submenu},
  tray::TrayIconBuilder,
  App,
};
use tauri_plugin_opener::OpenerExt;

/// Where "Open Virtual Drive" goes: after Search, Open and New Resource.
#[cfg(unix)]
const VIRTUAL_DRIVE_POSITION: usize = 3;

/// The tray menu and its "Open Virtual Drive" item, which is in the menu only
/// while the virtual drive is mounted.
#[cfg(unix)]
struct TrayMenu {
  menu: Menu<tauri::Wry>,
  virtual_drive: MenuItem<tauri::Wry>,
  shown: std::sync::Mutex<bool>,
}

/// Adds "Open Virtual Drive" to the tray menu while the drive is mounted and
/// takes it out again when it is not. Safe to call from any thread and with an
/// unchanged state.
#[cfg(unix)]
pub fn set_virtual_drive_mounted(app: &tauri::AppHandle, mounted: bool) {
  use tauri::Manager;
  let Some(tray) = app.try_state::<TrayMenu>() else {
    return;
  };
  let mut shown = tray.shown.lock().unwrap_or_else(|e| e.into_inner());
  if *shown == mounted {
    return;
  }
  let result = if mounted {
    tray
      .menu
      .insert(&tray.virtual_drive, VIRTUAL_DRIVE_POSITION)
  } else {
    tray.menu.remove(&tray.virtual_drive)
  };
  match result {
    Ok(()) => *shown = mounted,
    Err(error) => eprintln!("[tray] could not update the virtual drive item: {error}"),
  }
}

/// The app's ONLY tray icon.
///
/// Deliberately not declared in `tauri.conf.json` as well: an `app.trayIcon`
/// block makes Tauri build its own icon at startup, and this builder then adds
/// a second one. You get two identical icons in the tray, only this one having
/// a menu (the config can't attach one), and both vanish together when the
/// process dies — which reads as a rendering glitch rather than two real icons.
pub fn setup(
  app: &mut App,
  config: &atomic_server_lib::config::Config,
  shortcut: Option<&str>,
) -> tauri::Result<()> {
  let item = |id, label| MenuItem::with_id(app, id, label, true, None::<&str>);
  let server = Submenu::with_items(
    app,
    "Local Server",
    true,
    &[
      &item("tray-browser", "Open in Browser")?,
      &item("tray-config", "Show Configuration Folder")?,
    ],
  )?;

  // GTK tray menus have no accelerator group and ignore the tooltip.
  let search = match shortcut {
    Some(key) if cfg!(target_os = "linux") => MenuItem::with_id(
      app,
      "tray-search",
      format!("Search Atomic… ({key})"),
      true,
      None::<&str>,
    )?,
    _ => MenuItem::with_id(app, "tray-search", "Search Atomic…", true, shortcut)?,
  };
  let menu = Menu::with_items(
    app,
    &[
      &search,
      &item("tray-open", "Open atomic.place")?,
      &item("tray-new", "New Resource…")?,
      &PredefinedMenuItem::separator(app)?,
      &item("tray-settings", "Settings…")?,
      &server,
      &item("tray-docs", "Documentation")?,
      &PredefinedMenuItem::separator(app)?,
      &item("tray-quit", "Quit atomic.place")?,
    ],
  )?;

  // Not in the menu until the virtual drive is mounted.
  #[cfg(unix)]
  {
    use tauri::Manager;
    app.manage(TrayMenu {
      menu: menu.clone(),
      virtual_drive: item("tray-virtual-drive", "Open Virtual Drive")?,
      shown: std::sync::Mutex::new(false),
    });
  }

  let origin = config.get_origin();
  let config_dir = config.config_dir.to_string_lossy().into_owned();
  let tooltip = match shortcut {
    Some(_) if cfg!(target_os = "macos") => "atomic.place — Search with ⌥A",
    Some(_) => "atomic.place — Search with Alt+A",
    None => "atomic.place — Search Atomic",
  };

  TrayIconBuilder::new()
    .icon(app.default_window_icon().unwrap().clone())
    .tooltip(tooltip)
    .menu(&menu)
    .on_menu_event(move |app, event| {
      let result = match event.id.as_ref() {
        "tray-search" => return launcher::request(app, launcher::Request::Show),
        "tray-open" => {
          crate::show_main_window(app);
          return;
        }
        // Reuse the main window's app menu actions, including its active drive.
        "tray-new" => return launcher::launcher_run(app.clone(), "app-new-resource".into()),
        "tray-settings" => return launcher::launcher_run(app.clone(), "app-open-settings".into()),
        #[cfg(unix)]
        "tray-virtual-drive" => {
          if let Err(error) = crate::vfs::open_mount() {
            eprintln!("[tray] could not open the virtual drive: {error}");
          }
          return;
        }
        "tray-browser" => app.opener().open_url(&origin, None::<&str>),
        "tray-config" => app.opener().open_path(&config_dir, None::<&str>),
        "tray-docs" => app
          .opener()
          .open_url("https://docs.atomicdata.dev", None::<&str>),
        "tray-quit" => return app.exit(0),
        _ => return,
      };
      if let Err(error) = result {
        eprintln!("[tray] could not open {}: {error}", event.id.as_ref());
      }
    })
    .build(app)?;

  Ok(())
}
