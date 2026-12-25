//! The launcher: Option+A (Alt+A elsewhere) from any app, or "Open search" in the
//! tray menu, opens a small frameless window. The lightweight launcher page sends
//! queries to the main window, where the app's search and local database are
//! already running.
//!
//! The first time it creates a webview that we reuse afterwards.
//! It hides on Escape (`launcher_hide`), on losing focus, and after a pick.
//!
//! On macOS the window is a non-activating `NSPanel` (via `tauri-nspanel`), like
//! Spotlight: it takes keyboard focus without activating this app, so the app in
//! front (even a full-screen one) stays in front and the launcher floats over
//! it on every Space. A plain window cannot do that: macOS hands focus straight
//! back to the previous app and the blur handler would hide it again.
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, WebviewWindow};
#[cfg(not(target_os = "macos"))]
use tauri::{WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

pub const LABEL: &str = "launcher";
const PAGE: &str = "launcher.html";
const WIDTH: f64 = 680.0;
const HEIGHT: f64 = 460.0;
/// Option+A on macOS, Alt+A on Windows and Linux.
pub const SHORTCUT: &str = "Alt+A";

// Hiding the window can itself trigger the blur callback. End the search
// once per showing, and ignore requests still in flight after dismissal.
static SHOWN: AtomicBool = AtomicBool::new(false);

fn notify_hidden(app: &AppHandle) {
  if SHOWN.swap(false, Ordering::Relaxed) {
    let _ = app.emit_to("main", "atomic-launcher-hidden", ());
  }
}

/// Registers the shortcut and tells whether that worked. The window is created
/// on the first press. Never fails startup: a shortcut another app already owns
/// is only logged, and the tray item still opens the launcher.
pub fn setup(app: &AppHandle) -> bool {
  let plugin = tauri_plugin_global_shortcut::Builder::new()
    .with_handler(|app, _shortcut, event| {
      if event.state == ShortcutState::Pressed {
        request(app, Request::Toggle);
      }
    })
    .build();

  if let Err(e) = app.plugin(plugin) {
    eprintln!("[launcher] global shortcut plugin failed: {e}");
    return false;
  }

  if let Err(e) = app.global_shortcut().register(SHORTCUT) {
    eprintln!("[launcher] could not register Option/Alt+A (already taken?): {e}");
    return false;
  }

  true
}

#[cfg(target_os = "macos")]
mod panel {
  use super::{HEIGHT, LABEL, WIDTH};
  use objc2_app_kit::{NSApplicationActivationOptions, NSRunningApplication, NSWorkspace};
  use std::sync::Mutex;
  use tauri::{AppHandle, LogicalSize, Size, WebviewUrl};
  use tauri_nspanel::{
    tauri_panel, CollectionBehavior, ManagerExt, PanelBuilder, PanelLevel, StyleMask,
  };

  tauri_panel! {
    // Can become key (so the search input gets typing) without the app
    // becoming active.
    panel!(LauncherPanel {
      config: {
        can_become_key_window: true,
        is_floating_panel: true
      }
    })

    panel_event!(LauncherPanelEvents {
      window_did_resign_key(notification: &NSNotification) -> ()
    })
  }

  pub fn create(app: &AppHandle) -> tauri::Result<()> {
    let panel = PanelBuilder::<_, LauncherPanel>::new(app, LABEL)
      .url(WebviewUrl::App(super::PAGE.into()))
      .title("atomic.place launcher")
      .size(Size::Logical(LogicalSize::new(WIDTH, HEIGHT)))
      .resizable(false)
      // Above normal windows and full-screen apps' content.
      .level(PanelLevel::Status)
      .add_style_mask(StyleMask::empty().nonactivating_panel())
      // On every Space, also on top of full-screen apps.
      .collection_behavior(
        CollectionBehavior::new()
          .can_join_all_spaces()
          .full_screen_auxiliary(),
      )
      .with_window(|w| {
        // Let the palette draw its rounded edge through both the webview and panel.
        w.decorations(false)
          .transparent(true)
          .skip_taskbar(true)
          .visible(false)
          .focused(false)
      })
      .build()?;

    // Clicking another window or app resigns key: hide, like Spotlight.
    let weak = std::sync::Arc::downgrade(&panel);
    let handle = app.clone();
    let events = LauncherPanelEvents::new();
    events.window_did_resign_key(move |_| {
      if let Some(panel) = weak.upgrade() {
        panel.hide();
        super::notify_hidden(&handle);
      }
    });
    // The panel retains the handler.
    panel.set_event_handler(Some(events.as_ref()));
    Ok(())
  }

  /// pid of the app that was in front when the launcher opened.
  static PREVIOUS_APP: Mutex<Option<i32>> = Mutex::new(None);

  /// Remembers the frontmost app (unless it is this one) so a dismissal can
  /// give focus back to it. Main thread only.
  fn remember_frontmost() {
    let pid = NSWorkspace::sharedWorkspace()
      .frontmostApplication()
      .map(|app| app.processIdentifier())
      .filter(|pid| *pid != std::process::id() as i32);
    *PREVIOUS_APP.lock().unwrap_or_else(|e| e.into_inner()) = pid;
  }

  /// Brings the remembered app forward again, once. Main thread only.
  pub fn reactivate_previous() {
    let pid = PREVIOUS_APP
      .lock()
      .unwrap_or_else(|e| e.into_inner())
      .take();
    let Some(pid) = pid else { return };
    if let Some(app) = NSRunningApplication::runningApplicationWithProcessIdentifier(pid) {
      // Deprecated since macOS 14 (a no-op there), but still the call that
      // works for an app that is not active itself.
      #[allow(deprecated)]
      let options = NSApplicationActivationOptions::ActivateIgnoringOtherApps;
      let _ = app.activateWithOptions(options);
    }
  }

  pub fn show(app: &AppHandle) {
    remember_frontmost();
    if let Ok(panel) = app.get_webview_panel(LABEL) {
      panel.show_and_make_key();
    }
  }

  pub fn hide(app: &AppHandle) {
    if let Ok(panel) = app.get_webview_panel(LABEL) {
      panel.hide();
    }
  }
}

#[cfg(target_os = "macos")]
fn create_window(app: &AppHandle) -> tauri::Result<WebviewWindow> {
  panel::create(app)?;
  app
    .get_webview_window(LABEL)
    .ok_or(tauri::Error::WindowNotFound)
}

#[cfg(not(target_os = "macos"))]
fn create_window(app: &AppHandle) -> tauri::Result<WebviewWindow> {
  let window = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App(PAGE.into()))
    .title("atomic.place launcher")
    .inner_size(WIDTH, HEIGHT)
    .resizable(false)
    .decorations(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .visible(false)
    .focused(false)
    .build()?;

  let handle = window.clone();
  window.on_window_event(move |event| {
    if let WindowEvent::Focused(false) = event {
      let _ = handle.hide();
      notify_hidden(handle.app_handle());
    }
  });

  Ok(window)
}

/// Top third of the screen the pointer is on, horizontally centered.
fn place(app: &AppHandle, window: &WebviewWindow) {
  let monitor = app
    .cursor_position()
    .ok()
    .and_then(|p| app.monitor_from_point(p.x, p.y).ok().flatten())
    .or_else(|| app.primary_monitor().ok().flatten());

  let Some(monitor) = monitor else {
    let _ = window.center();
    return;
  };

  let scale = monitor.scale_factor();
  let origin = monitor.position().to_logical::<f64>(scale);
  let size: LogicalSize<f64> = monitor.size().to_logical(scale);
  let x = origin.x + (size.width - WIDTH) / 2.0;
  let y = origin.y + size.height * 0.18;
  let _ = window.set_position(LogicalPosition::new(x, y));
}

pub enum Request {
  /// Opens the launcher, or leaves it open.
  Show,
  /// Opens the launcher, or hides it when it is open.
  Toggle,
}

pub fn request(app: &AppHandle, request: Request) {
  let handle = app.clone();
  // AppKit and GTK windows are only touched on the main thread.
  #[cfg(not(windows))]
  let _ = app.run_on_main_thread(move || present(&handle, request));
  // WebView2 can deadlock when a webview is created inside a menu or shortcut
  // handler, which run on the main thread.
  #[cfg(windows)]
  std::thread::spawn(move || present(&handle, request));
}

fn present(app: &AppHandle, request: Request) {
  let window = match app.get_webview_window(LABEL) {
    Some(window) => window,
    None => match create_window(app) {
      Ok(window) => window,
      Err(e) => {
        eprintln!("[launcher] could not create the window: {e}");
        return;
      }
    },
  };

  if window.is_visible().unwrap_or(false) {
    match request {
      Request::Show => show(app, &window),
      Request::Toggle => dismiss(app, &window),
    }
    return;
  }

  place(app, &window);
  SHOWN.store(true, Ordering::Relaxed);
  show(app, &window);
  // Tells the page to clear the query and focus the input.
  let _ = window.eval("window.dispatchEvent(new CustomEvent('atomic-launcher-show'));");
}

fn show(app: &AppHandle, window: &WebviewWindow) {
  #[cfg(target_os = "macos")]
  {
    let _ = window;
    panel::show(app);
  }
  #[cfg(not(target_os = "macos"))]
  {
    let _ = app;
    let _ = window.show();
    let _ = window.set_focus();
  }
}

fn hide(app: &AppHandle, window: &WebviewWindow) {
  #[cfg(target_os = "macos")]
  {
    let _ = window;
    panel::hide(app);
  }
  #[cfg(not(target_os = "macos"))]
  {
    let _ = window.hide();
  }
  notify_hidden(app);
}

/// Hides the launcher without a pick and returns to the app the person was in
/// (macOS; elsewhere the window manager already does).
fn dismiss(app: &AppHandle, window: &WebviewWindow) {
  hide(app, window);
  #[cfg(target_os = "macos")]
  panel::reactivate_previous();
}

// Tauri supplies the calling webview. Neither the sender nor the destination
// is taken from the JavaScript payload.
#[tauri::command]
pub fn launcher_request(window: WebviewWindow, request: serde_json::Value) -> Result<(), String> {
  if window.label() != LABEL {
    return Err("Only the launcher can request a search".into());
  }
  if !SHOWN.load(Ordering::Relaxed) {
    return Ok(());
  }
  window
    .emit_to("main", "atomic-launcher-request", request)
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn launcher_results(window: WebviewWindow, results: serde_json::Value) -> Result<(), String> {
  if window.label() != "main" {
    return Err("Only the main window can send search results".into());
  }
  if !SHOWN.load(Ordering::Relaxed) {
    return Ok(());
  }
  window
    .emit_to(LABEL, "atomic-launcher-results", results)
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn launcher_hide(app: AppHandle) {
  // AppKit calls belong on the main thread; commands run elsewhere.
  let handle = app.clone();
  let _ = handle.run_on_main_thread(move || {
    if let Some(window) = app.get_webview_window(LABEL) {
      dismiss(&app, &window);
    }
  });
}

/// Brings the main window forward, dispatches `event` there and hides the
/// launcher.
fn focus_main(app: AppHandle, event: &'static str, detail: String) {
  crate::show_main_window(&app);
  // AppKit calls belong on the main thread; commands run elsewhere.
  let handle = app.clone();
  let _ = handle.run_on_main_thread(move || {
    // After the main window has focus: with no window of ours left to focus,
    // macOS hands focus back to the previous app.
    if let Some(window) = app.get_webview_window(LABEL) {
      hide(&app, &window);
    }
    if let Some(main) = app.get_webview_window("main") {
      let js = format!(
        "window.dispatchEvent(new CustomEvent('{event}', {{ detail: {} }}));",
        serde_json::to_string(&detail).expect("a string always serializes")
      );
      let _ = main.eval(&js);
    }
  });
}

/// Opens an in-app path (`/app/show?...`) in the main window and hides the
/// launcher.
#[tauri::command]
pub fn launcher_open(app: AppHandle, path: String) {
  focus_main(app, "atomic-launcher-open", path);
}

/// Runs an app-menu item (New resource, Settings, …) by its id in the main
/// window, which owns the dialogs and routes they open, and hides the
/// launcher.
#[tauri::command]
pub fn launcher_run(app: AppHandle, item_id: String) {
  focus_main(app, "atomic-launcher-run", item_id);
}
