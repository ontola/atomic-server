use crate::launcher;
use tauri::{
  menu::{Menu, MenuItem, PredefinedMenuItem},
  tray::TrayIconBuilder,
  App,
};
use tauri_plugin_opener::OpenerExt;

/// The app's ONLY tray icon.
///
/// Deliberately not declared in `tauri.conf.json` as well: an `app.trayIcon`
/// block makes Tauri build its own icon at startup, and this builder then adds
/// a second one. You get two identical icons in the tray, only this one having
/// a menu (the config can't attach one), and both vanish together when the
/// process dies — which reads as a rendering glitch rather than two real icons.
///
/// `search_shortcut` is whether the launcher got its global shortcut. Another app
/// may own it, and then the menu must not promise it.
pub fn setup(
  app: &mut App,
  config: &atomic_server_lib::config::Config,
  search_shortcut: bool,
) -> tauri::Result<()> {
  let open = MenuItem::with_id(app, "open", "Open", true, None::<&str>)?;
  // The accelerator only labels the item; the global shortcut does the work.
  let accelerator = search_shortcut.then_some(launcher::SHORTCUT);
  // Tray menus on Linux do not show accelerators.
  #[cfg(target_os = "linux")]
  let search_label = accelerator.map_or("Open search".into(), |key| format!("Open search ({key})"));
  #[cfg(not(target_os = "linux"))]
  let search_label = "Open search";
  let search = MenuItem::with_id(app, "search", search_label, true, accelerator)?;
  let browser = MenuItem::with_id(app, "browser", "Open in browser", true, None::<&str>)?;
  let config_item = MenuItem::with_id(app, "config", "Config folder", true, None::<&str>)?;
  let docs = MenuItem::with_id(app, "docs", "Atomic Data Docs", true, None::<&str>)?;
  let sep = PredefinedMenuItem::separator(app)?;
  let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;

  let menu = Menu::with_items(
    app,
    &[&open, &search, &browser, &config_item, &docs, &sep, &quit],
  )?;
  // A development build often runs next to the installed app, with the same icon.
  let name = if cfg!(debug_assertions) {
    "atomic.place (dev)"
  } else {
    "atomic.place"
  };
  if cfg!(debug_assertions) {
    menu.prepend(&PredefinedMenuItem::separator(app)?)?;
    menu.prepend(&MenuItem::new(app, name, false, None::<&str>)?)?;
  }

  let origin = config.get_origin();
  let config_dir = config.config_dir.to_str().unwrap().to_string();

  // Only the shape of a template image counts: macOS draws it white or black to
  // match the menu bar.
  #[cfg(target_os = "macos")]
  let tray = TrayIconBuilder::new()
    .icon(tauri::include_image!("./icons/tray-template.png"))
    .icon_as_template(true);
  #[cfg(not(target_os = "macos"))]
  let tray = TrayIconBuilder::new().icon(app.default_window_icon().unwrap().clone());

  tray
    .tooltip(name)
    .menu(&menu)
    .on_menu_event(move |app, event| match event.id.as_ref() {
      // Not `process::exit`, which skips the cleanup on `RunEvent::Exit`.
      "quit" => app.exit(0),
      "open" => crate::show_main_window(app),
      "search" => launcher::request(app, launcher::Request::Show),
      "browser" => {
        app.opener().open_url(&origin, None::<&str>).unwrap();
      }
      "config" => {
        app.opener().open_path(&config_dir, None::<&str>).unwrap();
      }
      "docs" => {
        app
          .opener()
          .open_url("https://docs.atomicdata.dev", None::<&str>)
          .unwrap();
      }
      _ => {}
    })
    .build(app)?;

  Ok(())
}
