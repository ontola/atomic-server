# atomic_kotlin

Atomic Data for Kotlin apps: Android, Wear OS and the JVM. One `AtomicNode` is
one device: a local database (redb), a signing agent, and peer-to-peer sync of
a drive with the account's other devices over Iroh. No server is needed; a
server or an always-on node can join as one more peer.

The Kotlin API is generated from the Rust crate in `rust/` by
[UniFFI](https://mozilla.github.io/uniffi-rs/), in the package
`uniffi.atomic_kotlin`. The Flutter counterpart is
[`atomic_store_flutter`](../atomic_store_flutter/README.md).

```kotlin
val node = AtomicNode.open(context.filesDir.resolve("atomic").absolutePath)
val (agent, secret) = node.createAgent("Alice")      // keep `secret` safe
val drive = node.createDrive("Notes")
node.setActiveDrive(drive)

val note = node.create(listOf(
    PropertyValue(IS_A, AtomicValue.ResourceArray(listOf(FOLDER))),
    PropertyValue(PARENT, AtomicValue.AtomicUrl(drive)),
    PropertyValue(NAME, AtomicValue.String("Hello")),
))                                                    // one signed commit
node.update(note, listOf(PropertyValue(NAME, AtomicValue.String("Hi"))), emptyList())
val children = node.query(QueryParams(property = PARENT, value = AtomicValue.AtomicUrl(drive)))
```

Every call that touches the store or the network is a `suspend fun`. Errors
are `AtomicException` subclasses (`NotFound`, `Invalid`, `Network`, `Other`)
whose `message` can be shown to a person.

## Devices

```kotlin
val myId = node.startPeer("Pixel Watch")   // once per process; returns the node id
node.signIn(secretFromPhone)              // a second device of the same person
node.setActiveDrive(drive)
node.addPeer(phoneNodeId)                  // remember; it dials when it can
node.pair(phoneNodeId)                     // remember and sync now
node.peers()                               // known and connected devices
node.syncNow(timeoutMs = 8_000u)           // before the app is suspended
```

After `startPeer` the node connects to known peers by itself and pushes every
local write to the connected ones. Android may freeze an app right after a tap
(Wear OS does this aggressively), so call `syncNow` after a write that must
reach the other devices now.

`node.watch()` gives a `ChangeWatcher`; `watcher.next(timeoutMs)` returns the
subject of the next changed resource (local or synced in), `""` when changes
were missed, `null` on timeout.

## Sharing without a server

```kotlin
val token = node.createInvite(target = null, write = true, validDays = 7u)
// send token + node.nodeId() to the other person, e.g. in a QR code
node.acceptInvite(inviterNodeId, token)  // on their device: grants access, then syncs
```

## Many small records: a log

A resource costs kilobytes. For many small records (feeds, readings,
check-ins) keep them as entries in a log under one resource: about 275 bytes
each on day pages.

```kotlin
val id = node.appendLogEntry(baby, """{"t":"Feed","kind":"feed"}""", "2026-12-06", null)
node.putLogEntry(id, """{"t":"Feed","kind":"feed","ml":90}""")
val recent = node.recentLogEntries(baby, 50u) // JSON array, oldest first
node.removeLogEntry(id)
```

## Add it to an Android app

Prerequisites: Rust ([rustup](https://rustup.rs); the repository's
`rust-toolchain.toml` pins the version), the Android NDK, and
[cargo-ndk](https://github.com/bbqsrc/cargo-ndk)
(`cargo install cargo-ndk`, `rustup target add aarch64-linux-android armv7-linux-androideabi`).

In the app module's `build.gradle.kts`, build the native libraries and
generate the bindings from a checkout of this repository:

```kotlin
val atomicRust = rootProject.projectDir.resolve("../atomic-server/packages/atomic_kotlin/rust")
val jniOut = layout.buildDirectory.dir("rustJniLibs")
val bindingsOut = layout.buildDirectory.dir("generated/uniffi")

val buildRustAndroid by tasks.registering(Exec::class) {
    workingDir = atomicRust
    commandLine("cargo", "ndk", "-t", "arm64-v8a", "-t", "armeabi-v7a",
        "-o", jniOut.get().asFile.absolutePath, "build", "--release", "--lib")
}
val buildRustHost by tasks.registering(Exec::class) {
    workingDir = atomicRust
    commandLine("cargo", "build", "--lib")
}
val generateBindings by tasks.registering(Exec::class) {
    dependsOn(buildRustHost)
    workingDir = atomicRust
    commandLine("cargo", "run", "--features", "uniffi/cli", "--bin", "uniffi-bindgen", "--",
        "generate", "--library", "target/debug/" + System.mapLibraryName("atomic_kotlin"),
        "--language", "kotlin", "--no-format", "--out-dir", bindingsOut.get().asFile.absolutePath)
}

android {
    sourceSets["main"].jniLibs.srcDir(jniOut)
    sourceSets["main"].java.srcDir(bindingsOut)
}
tasks.named("preBuild") { dependsOn(buildRustAndroid, generateBindings) }

dependencies {
    implementation("net.java.dev.jna:jna:5.17.0@aar")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.10.2")
}
```

The first build compiles `atomic_lib` and Iroh, about ten minutes cold. The
crate has no debug info in dev builds and uses fat LTO in release, so the
libraries stay small enough to install over Wi-Fi.

## Your own Rust code

Iroh runs one endpoint per process and the store is opened once per
directory, so an app must not load a second native library that also links
`atomic_lib`. An app with its own Rust code (domain logic shared between a
phone and a watch, say) depends on this crate instead, and builds one library
that carries both APIs:

```toml
[lib]
crate-type = ["cdylib", "lib"]

[dependencies]
atomic_kotlin = { git = "https://github.com/ontola/atomic-server", rev = "<sha>" }
uniffi = "0.33"   # the same version as atomic_kotlin
```

```rust
use std::sync::Arc;
use atomic_kotlin::AtomicNode;

uniffi::setup_scaffolding!();

#[uniffi::export(async_runtime = "tokio")]
pub async fn open_count(node: Arc<AtomicNode>) -> u64 {
    let db = node.db();   // the atomic_lib Db, for anything the binding does not name
    // ...
    0
}
```

Kotlin opens the node with `AtomicNode.open(...)` and passes it to your
functions. Generate the bindings from *your* library with
`uniffi-bindgen generate --library`: library mode writes both packages,
`uniffi.atomic_kotlin` and yours.

## Tests

```sh
cd rust && cargo test        # the node: store, agent, drives, query, trash, watch, invites
cd jvm && gradle test        # the generated Kotlin API against a host build
```

Peer-to-peer sync is covered by `atomic_lib`'s Iroh tests; one process holds
one Iroh endpoint, so these tests do not pair two nodes.
