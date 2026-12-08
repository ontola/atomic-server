# hello_atomic

The smallest app on Atomic Data: it opens a local node, creates a resource,
names it, saves it, reads it back and watches it live (`lib/main.dart`, about
100 lines). Rename the resource in the text field and the watcher updates.

## From an empty folder to a running app

1. Install the prerequisites:
   - [Flutter](https://docs.flutter.dev/get-started/install) 3.44 or newer;
   - [Rust via rustup](https://rustup.rs): in the repository the example
     builds the Rust library from source (rustup fetches the toolchain pinned
     in the repo's `rust-toolchain.toml`);
   - Linux desktop: `sudo apt install clang cmake ninja-build pkg-config libgtk-3-dev`;
     Android: the NDK; iOS/macOS: Xcode.
2. Get the code:
   ```bash
   git clone https://github.com/ontola/atomic-server
   cd atomic-server/packages/atomic_sync_flutter/example
   ```
3. Run it (the first build compiles `atomic_lib`, about 10 minutes cold):
   ```bash
   flutter pub get
   flutter run -d linux     # or macos, an Android emulator, an iOS simulator
   ```

## Starting your own app from it

```bash
flutter create --platforms=linux,android,ios,macos my_app && cd my_app
```

Add the packages from pub.dev (no Rust needed where a precompiled library
exists, see the package README):

```bash
flutter pub add atomic_sync_flutter atomic_sync path_provider
```

Then copy `lib/main.dart`. Persist `node.agentSecret` (see the comment in
`main.dart`) or every start is a new identity.
