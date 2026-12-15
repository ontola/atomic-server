//! The macOS recorder belongs to the main page that asked for it. No audio
//! crosses the embedded server or the app-wide event bus.
use std::sync::{Mutex, MutexGuard};
use tauri::{ipc::Channel, WebviewWindow};

extern "C" {
  fn atomic_meeting_start(id: u32, mode: i32, callback: extern "C" fn(u32, i32, *const f32, i32));
  fn atomic_meeting_stop(id: u32);
}

#[derive(serde::Serialize)]
pub(super) struct AudioEvent {
  kind: i32,
  #[serde(skip_serializing_if = "Vec::is_empty")]
  samples: Vec<f32>,
}

struct Recording {
  id: u32,
  channel: Option<Channel<AudioEvent>>,
  stopping: bool,
}

// Swift calls back without a webview or app handle. Keep the slot occupied
// until its terminal event, including while a permission prompt is open.
struct Recorder {
  active: Option<Recording>,
  cancelled: Option<u32>,
}

fn recorder() -> MutexGuard<'static, Recorder> {
  static STATE: Mutex<Recorder> = Mutex::new(Recorder {
    active: None,
    cancelled: None,
  });
  STATE.lock().unwrap_or_else(|e| e.into_inner())
}

// Match the native recorder's AudioMode. Reject unknown modes before
// acquiring a session, so a client can never opt into broader audio by typo.
#[derive(serde::Deserialize)]
#[serde(rename_all = "lowercase")]
#[repr(i32)]
pub(super) enum AudioMode {
  Mic = 0,
  Shared = 1,
  System = 2,
}

#[tauri::command]
pub(super) fn start_meeting_audio(
  window: WebviewWindow,
  id: u32,
  mode: AudioMode,
  channel: Channel<AudioEvent>,
) -> Result<(), &'static str> {
  if window.label() != "main" || id == 0 {
    return Err("Invalid meeting recorder request.");
  }
  let mut state = recorder();
  if state.cancelled == Some(id) {
    // A very quick cancel may arrive before the channel has been registered.
    state.cancelled = None;
    drop(state);
    return channel
      .send(AudioEvent {
        kind: 5,
        samples: Vec::new(),
      })
      .map_err(|_| "The meeting page is no longer available.");
  }
  if state.active.is_some() {
    return Err("A meeting recording is already active.");
  }
  state.active = Some(Recording {
    id,
    channel: Some(channel),
    stopping: false,
  });
  // SAFETY: Both Swift entry points only enqueue work on the main queue.
  // They never call back under this lock. The callback has static lifetime.
  unsafe { atomic_meeting_start(id, mode as i32, deliver) };
  Ok(())
}

#[tauri::command]
pub(super) fn stop_meeting_audio(window: WebviewWindow, id: u32) -> Result<(), &'static str> {
  if window.label() != "main" || id == 0 {
    return Err("Invalid meeting recorder request.");
  }
  let mut state = recorder();
  if let Some(recording) = state.active.as_mut().filter(|r| r.id == id) {
    // Keep delivering the tail and the final acknowledgement on normal Stop.
    recording.stop();
  } else {
    state.cancelled = Some(id);
  }
  Ok(())
}

impl Recording {
  fn stop(&mut self) {
    if !self.stopping {
      self.stopping = true;
      // SAFETY: Enqueue the stop for this active ID, as above.
      unsafe { atomic_meeting_stop(self.id) };
    }
  }
}

/// A lost page cannot receive any more samples, even if a new page loads
/// under the same window label. Drop the channel outside the recorder lock.
pub(super) fn disconnect() {
  let mut state = recorder();
  if let Some(recording) = state.active.as_mut() {
    recording.stop();
    let channel = recording.channel.take();
    drop(state);
    drop(channel);
  }
}

extern "C" fn deliver(id: u32, kind: i32, ptr: *const f32, len: i32) {
  let channel = {
    let mut state = recorder();
    let Some(recording) = state.active.as_ref().filter(|r| r.id == id) else {
      return;
    };
    match kind {
      0..=2 => recording.channel.clone(), // started, microphone, shared
      3..=5 => state.active.take().and_then(|r| r.channel), // ended, failed, stopped
      _ => return,
    }
  };
  let Some(channel) = channel else { return };
  let samples = if matches!(kind, 1 | 2) {
    if ptr.is_null() || len <= 0 {
      return;
    }
    // SAFETY: Swift borrows a contiguous Float buffer for this callback
    // only. Copy the samples before the buffer goes back to the recorder.
    unsafe { std::slice::from_raw_parts(ptr, len as usize) }.to_vec()
  } else {
    Vec::new()
  };
  if channel.send(AudioEvent { kind, samples }).is_err() {
    let mut state = recorder();
    if let Some(recording) = state.active.as_mut().filter(|r| r.id == id) {
      recording.stop();
      recording.channel.take();
    }
  }
}
