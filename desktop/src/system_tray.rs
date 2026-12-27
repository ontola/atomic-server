use crate::launcher;
use tauri::{
  menu::{Menu, MenuItem, PredefinedMenuItem},
  tray::TrayIconBuilder,
  App,
};
use tauri_plugin_opener::OpenerExt;

/// The tray menu and its "Open Virtual Drive" item, which is in the menu only
/// while the virtual drive is mounted.
#[cfg(unix)]
struct TrayMenu {
  menu: Menu<tauri::Wry>,
  virtual_drive: MenuItem<tauri::Wry>,
  /// Where the item goes: after "Settings…".
  position: usize,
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
    tray.menu.insert(&tray.virtual_drive, tray.position)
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
  let new = MenuItem::with_id(app, "new", "New Resource…", true, None::<&str>)?;
  let settings = MenuItem::with_id(app, "settings", "Settings…", true, None::<&str>)?;
  let browser = MenuItem::with_id(app, "browser", "Open in browser", true, None::<&str>)?;
  let config_item = MenuItem::with_id(app, "config", "Config folder", true, None::<&str>)?;
  let docs = MenuItem::with_id(app, "docs", "Atomic Data Docs", true, None::<&str>)?;
  let sep = PredefinedMenuItem::separator(app)?;
  let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;

  let menu = Menu::with_items(
    app,
    &[
      &open,
      &search,
      &new,
      &settings,
      &browser,
      &config_item,
      &docs,
      &sep,
      &quit,
    ],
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

  // Not in the menu until the virtual drive is mounted.
  #[cfg(unix)]
  {
    use tauri::Manager;
    let position = menu
      .items()?
      .iter()
      .position(|i| i.id() == "browser")
      .unwrap_or(0);
    app.manage(TrayMenu {
      menu: menu.clone(),
      virtual_drive: MenuItem::with_id(
        app,
        "virtual-drive",
        "Open Virtual Drive",
        true,
        None::<&str>,
      )?,
      position,
      shown: std::sync::Mutex::new(false),
    });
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

  let tray = tray
    .tooltip(name)
    .menu(&menu)
    .on_menu_event(move |app, event| match event.id.as_ref() {
      // Not `process::exit`, which skips the cleanup on `RunEvent::Exit`.
      "quit" => app.exit(0),
      "open" => crate::show_main_window(app),
      "search" => launcher::request(app, launcher::Request::Show),
      // Run the main window's app menu actions, on its active drive.
      "new" => launcher::launcher_run(app.clone(), "app-new-resource".into()),
      "settings" => launcher::launcher_run(app.clone(), "app-open-settings".into()),
      #[cfg(unix)]
      "virtual-drive" => {
        if let Err(error) = crate::vfs::open_mount() {
          eprintln!("[tray] could not open the virtual drive: {error}");
        }
      }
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
  #[cfg(target_os = "macos")]
  tray.with_inner_tray_icon(|tray| {
    if let Some(item) = tray.ns_status_item() {
      show_menu_over_full_screen_apps(item);
    }
  })?;
  #[cfg(not(target_os = "macos"))]
  let _ = tray;

  Ok(())
}

/// Lets the tray menu open over another app's full-screen window.
///
/// macOS 27 puts the menu of an app with a Dock icon on the desktop. Someone who
/// looks at a full-screen app then sees nothing happen. How the menu is opened
/// makes no difference. Dropping the Dock icon meanwhile does help, but that
/// throws our own full-screen window back to the desktop. So the menu becomes a
/// child of a panel that is on every Space, and goes where the panel is. Main
/// thread only.
#[cfg(target_os = "macos")]
fn show_menu_over_full_screen_apps(
  item: tauri_nspanel::objc2::rc::Retained<objc2_app_kit::NSStatusItem>,
) {
  use objc2_app_kit::{
    NSApplication, NSApplicationActivationPolicy, NSBackingStoreType, NSColor, NSEvent,
    NSEventMask, NSPanel, NSPopUpMenuWindowLevel, NSWindowCollectionBehavior, NSWindowOrderingMode,
    NSWindowStyleMask, NSWorkspace,
  };
  use std::{cell::Cell, ptr::NonNull};
  use tauri_nspanel::{
    objc2::{MainThreadMarker, MainThreadOnly},
    objc2_foundation::{
      NSArray, NSDefaultRunLoopMode, NSPoint, NSRect, NSRunLoop, NSRunLoopCommonModes, NSSize,
      NSTimer,
    },
  };

  let Some(main_thread) = MainThreadMarker::new() else {
    return;
  };
  // Invisible, and never takes focus or clicks.
  let panel = NSPanel::initWithContentRect_styleMask_backing_defer(
    NSPanel::alloc(main_thread),
    NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(1.0, 1.0)),
    NSWindowStyleMask::Borderless | NSWindowStyleMask::NonactivatingPanel,
    NSBackingStoreType::Buffered,
    false,
  );
  panel.setCollectionBehavior(
    NSWindowCollectionBehavior::CanJoinAllSpaces | NSWindowCollectionBehavior::FullScreenAuxiliary,
  );
  // A child window gets the level of its parent.
  panel.setLevel(NSPopUpMenuWindowLevel);
  panel.setOpaque(false);
  panel.setBackgroundColor(Some(&NSColor::clearColor()));
  panel.setHasShadow(false);
  panel.setIgnoresMouseEvents(true);
  panel.setHidesOnDeactivate(false);

  let before_click = block2::RcBlock::new(move |event: NonNull<NSEvent>| -> *mut NSEvent {
    let pass_on = event.as_ptr();
    // SAFETY: AppKit passes a live event for the duration of this call.
    let clicked = unsafe { event.as_ref() }.window(main_thread);
    let icon = item.button(main_thread).and_then(|button| button.window());
    let Some(icon) = icon.filter(|icon| clicked.as_ref() == Some(icon)) else {
      return pass_on;
    };
    let app = NSApplication::sharedApplication(main_thread);
    // Not `isActive`, which can be true while the launcher floats over another app.
    let in_front = NSWorkspace::sharedWorkspace()
      .frontmostApplication()
      .is_some_and(|app| app.processIdentifier() == std::process::id() as i32);
    // The menu already shows in both cases.
    if in_front || app.activationPolicy() != NSApplicationActivationPolicy::Regular {
      return pass_on;
    }

    panel.setFrameOrigin(icon.frame().origin);
    panel.orderFrontRegardless();

    // AppKit has no event for a new menu window, so look for it while the menu
    // opens. The common modes include the one of an open menu.
    let menu_panel = panel.clone();
    let looks_left = Cell::new(20);
    let adopt = block2::RcBlock::new(move |timer: NonNull<NSTimer>| {
      for window in NSApplication::sharedApplication(main_thread).windows() {
        if window.level() == NSPopUpMenuWindowLevel
          && window.isVisible()
          && window.parentWindow().is_none()
          && window.windowNumber() != menu_panel.windowNumber()
        {
          // SAFETY: both windows are alive, and the menu window is no ancestor
          // of the panel. `clean_up` takes it out again.
          unsafe { menu_panel.addChildWindow_ordered(&window, NSWindowOrderingMode::Above) };
        }
      }
      looks_left.set(looks_left.get() - 1);
      if looks_left.get() == 0 {
        // SAFETY: the timer is alive while it fires.
        unsafe { timer.as_ref() }.invalidate();
      }
    });
    // SAFETY: the timer fires on the main thread, where it is added.
    let timer = unsafe { NSTimer::timerWithTimeInterval_repeats_block(0.01, true, &adopt) };
    // SAFETY: the mode is a constant of AppKit.
    unsafe { NSRunLoop::mainRunLoop().addTimer_forMode(&timer, NSRunLoopCommonModes) };

    // An open menu keeps the run loop in another mode, so this waits until the
    // menu is closed. It also runs when no menu opened.
    let menu_panel = panel.clone();
    let clean_up = block2::RcBlock::new(move || {
      timer.invalidate();
      // AppKit can use a menu window again for another menu.
      for window in menu_panel.childWindows().iter().flatten() {
        menu_panel.removeChildWindow(&window);
      }
      menu_panel.orderOut(None);
    });
    // SAFETY: the block runs on this thread.
    unsafe {
      NSRunLoop::mainRunLoop()
        .performInModes_block(&NSArray::from_slice(&[NSDefaultRunLoopMode]), &clean_up);
    }
    pass_on
  });
  // SAFETY: the block returns the event it got. AppKit calls it on the main
  // thread, before the click reaches the icon.
  let monitor = unsafe {
    NSEvent::addLocalMonitorForEventsMatchingMask_handler(
      NSEventMask::LeftMouseDown | NSEventMask::RightMouseDown,
      &before_click,
    )
  };
  // It stays for as long as the app runs.
  std::mem::forget(monitor);
}
