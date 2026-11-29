//! The launcher: Option+A (Alt+A elsewhere) from any app opens a small frameless
//! window showing the app's Cmd+K search palette (`/app/launcher`). Picking a
//! result hands it to the main window and hides the launcher again.
//!
//! The launcher is a second webview of the same app, created on the first
//! shortcut press (so the main window boots and takes the local database
//! first) and kept hidden afterwards so reopening is instant. It hides itself on Escape (the page calls
//! `launcher_hide`), on losing focus, and after a result is chosen.
use tauri::{
  AppHandle, LogicalPosition, LogicalSize, Manager, WebviewUrl, WebviewWindow,
  WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

pub const LABEL: &str = "launcher";
const WIDTH: f64 = 680.0;
const HEIGHT: f64 = 460.0;

/// When the launcher was last shown. macOS hands focus back and forth between
/// the app that was in front and ours for a few frames while it activates us,
/// so a blur right after showing is not the person clicking away.
static SHOWN_AT: std::sync::Mutex<Option<std::time::Instant>> = std::sync::Mutex::new(None);
const BLUR_GRACE: std::time::Duration = std::time::Duration::from_millis(400);

/// Option+A on macOS, Alt+A on Windows and Linux.
fn shortcut() -> Shortcut {
  Shortcut::new(Some(Modifiers::ALT), Code::KeyA)
}

/// Registers the shortcut. The window is created on the first press. Never
/// fails startup: a shortcut another app already owns is only logged.
pub fn setup(app: &AppHandle) {
  let plugin = tauri_plugin_global_shortcut::Builder::new()
    .with_handler(|app, _shortcut, event| {
      if event.state == ShortcutState::Pressed {
        toggle(app);
      }
    })
    .build();

  if let Err(e) = app.plugin(plugin) {
    eprintln!("[launcher] global shortcut plugin failed: {e}");
    return;
  }

  if let Err(e) = app.global_shortcut().register(shortcut()) {
    eprintln!("[launcher] could not register Option/Alt+A (already taken?): {e}");
  }
}

fn create_window(app: &AppHandle) -> tauri::Result<WebviewWindow> {
  let window = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("app/launcher".into()))
    .title("atomic.place launcher")
    .inner_size(WIDTH, HEIGHT)
    .resizable(false)
    .decorations(false)
    .always_on_top(true)
    .skip_taskbar(true)
    // Appears on whichever Space is current (macOS) instead of dragging the
    // person to the Space the main window lives on.
    .visible_on_all_workspaces(true)
    .visible(false)
    .focused(false)
    .build()?;

  let handle = window.clone();
  window.on_window_event(move |event| {
    if let WindowEvent::Focused(false) = event {
      let just_shown = SHOWN_AT
        .lock()
        .ok()
        .and_then(|at| *at)
        .is_some_and(|at| at.elapsed() < BLUR_GRACE);
      if just_shown {
        // Take the focus back instead of hiding.
        let _ = handle.set_focus();
      } else {
        let _ = handle.hide();
      }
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

fn toggle(app: &AppHandle) {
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
    let _ = window.hide();
    return;
  }

  place(app, &window);
  if let Ok(mut at) = SHOWN_AT.lock() {
    *at = Some(std::time::Instant::now());
  }
  let _ = window.show();
  let _ = window.set_focus();
  // Tells the page to clear the query and focus the input.
  let _ = window.eval("window.dispatchEvent(new CustomEvent('atomic-launcher-show'));");
}

#[tauri::command]
pub fn launcher_hide(app: AppHandle) {
  if let Some(window) = app.get_webview_window(LABEL) {
    let _ = window.hide();
  }
}

/// Opens an in-app path (`/app/show?...`) in the main window and hides the
/// launcher.
#[tauri::command]
pub fn launcher_open(app: AppHandle, path: String) {
  if let Some(window) = app.get_webview_window(LABEL) {
    let _ = window.hide();
  }

  let Some(main) = app.get_webview_window("main") else {
    return;
  };

  let _ = main.show();
  let _ = main.unminimize();
  let _ = main.set_focus();
  let js = format!(
    "window.dispatchEvent(new CustomEvent('atomic-launcher-open', {{ detail: {} }}));",
    serde_json::to_string(&path).expect("a string always serializes")
  );
  let _ = main.eval(&js);
}
