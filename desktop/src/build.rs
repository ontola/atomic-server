use std::path::Path;

fn main() {
  ensure_frontend_dist();
  if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
    build_meeting_audio();
  }
  tauri_build::build()
}

/// `tauri::generate_context!()` requires `build.frontendDist` to exist at compile
/// time. Production/desktop builds populate it via `beforeBuildCommand`
/// (`pnpm -C browser/data-browser build:tauri`). Workspace `cargo test` /
/// `cargo nextest run` compile this crate without that step, so we create a
/// minimal stub when the directory is missing.
fn ensure_frontend_dist() {
  let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
  let frontend_dist = manifest_dir.join("../browser/data-browser/dist-tauri");

  if frontend_dist.exists() {
    return;
  }

  println!(
    "cargo:warning=Creating stub {} for compile-only build; run `pnpm -C browser/data-browser build:tauri` before packaging the desktop app",
    frontend_dist.display()
  );

  std::fs::create_dir_all(&frontend_dist).expect("create dist-tauri stub directory");
  std::fs::write(
    frontend_dist.join("index.html"),
    "<!DOCTYPE html><html><head><meta charset=\"utf-8\"></head><body></body></html>",
  )
  .expect("write dist-tauri stub index.html");
}

// Link the recorder into the app so the system picker, audio permissions
// and microphone indicator all belong to the same signed application.
fn build_meeting_audio() {
  use std::{env, path::PathBuf, process::Command};

  println!("cargo:rerun-if-changed=src/MeetingAudio.swift");
  let arch = match env::var("CARGO_CFG_TARGET_ARCH").unwrap().as_str() {
    "aarch64" => "arm64",
    "x86_64" => "x86_64",
    other => panic!("unsupported macOS architecture {other}"),
  };
  let output = PathBuf::from(env::var_os("OUT_DIR").unwrap());
  let xcrun_path = |args: &[&str]| {
    let path = Command::new("xcrun")
      .args(args)
      .output()
      .expect("Xcode is required for macOS");
    assert!(path.status.success(), "xcrun {args:?} failed");
    PathBuf::from(String::from_utf8(path.stdout).unwrap().trim())
  };
  let sdk = xcrun_path(&["--sdk", "macosx", "--show-sdk-path"]);
  let swift = xcrun_path(&["--find", "swiftc"]);
  let status = Command::new(&swift)
    .args([
      "-swift-version",
      "5",
      "-parse-as-library",
      "-O",
      "-emit-library",
      "-static",
      "-target",
    ])
    .arg(format!("{arch}-apple-macosx11.0"))
    .arg("-sdk")
    .arg(&sdk)
    .args(["src/MeetingAudio.swift", "-o"])
    .arg(output.join("libAtomicMeeting.a"))
    .status()
    .expect("swiftc must be installed with Xcode");
  assert!(
    status.success(),
    "building the macOS meeting recorder failed"
  );

  for dir in [
    output,
    sdk.join("usr/lib/swift"),
    swift.parent().unwrap().join("../lib/swift/macosx"),
  ] {
    println!("cargo:rustc-link-search=native={}", dir.display());
  }
  println!("cargo:rustc-link-lib=static=AtomicMeeting");
  for framework in ["AppKit", "AVFoundation", "CoreMedia", "AudioToolbox"] {
    println!("cargo:rustc-link-lib=framework={framework}");
  }
  println!("cargo:rustc-link-arg=-Wl,-weak_framework,ScreenCaptureKit");
  println!("cargo:rustc-link-arg=-Wl,-rpath,/usr/lib/swift");
}
