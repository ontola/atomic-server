# Local Actix HTTP fix

`actix-http/` is the released crates.io 3.22.1 source with the HTTP/1 dispatcher
fix from [Actix PR #4475](https://github.com/actix/actix-web/pull/4475). Its normal
published manifest, lockfile, MIT and Apache licenses are retained. The adjacent
provenance record pins the registry archive, patch and modified-file hashes.
Only `src/h1/dispatcher.rs` and `src/h1/dispatcher_tests.rs` differ from that
archive; the patch includes twelve regression tests.

A complete request can already be buffered when a busy worker resumes after
the request-head deadline. The dispatcher checks readable requests before
returning a timeout, while preserving incomplete-head deadlines, upgraded
protocol bytes and normal upload behavior. This does not disable timeouts or
add client retries. It does not prove every browser failure is the same bug.

The root `[patch.crates-io]` and exact server requirement select this same source
for local builds, CI, repository-built release binaries and Docker images.
The crate is excluded from Atomic's workspace membership. Its own HTTP/1 suite
is run separately from the ordinary Atomic tests by `actix-http-patch.yml`:

```sh
bash server/vendor/test-actix-http.sh
```

The script tests an exact temporary copy outside Atomic's workspace: invoking
Cargo directly in the nested vendor directory still discovers its ancestor
workspace. It preserves the published manifest and lockfile, retains the
repository's Rust toolchain, runs one test thread, and removes the temporary
source on exit. Build outputs stay in
`target/actix-http-patch-tests` for reuse; `CARGO_TARGET_DIR` can select another
stable location outside the vendor source.

## Consumers and releases

Cargo honors patches only in the consuming top-level workspace. A project that
depends on Atomic Server must add its own override pointing to this directory
and update its lockfile; a dependency's patch is ignored. Verify `cargo metadata`
resolves exactly one `actix-http` package from this directory.

Cargo packaging strips root patches, so **this does not repair `cargo install
atomic-server` from crates.io**. Do not publish a crates.io release claiming this
fix until a fixed upstream registry version is selected or a supported packaging
solution is reviewed. Repository-built artifacts and downstream root overrides
must be validated on their actual dependency graphs.

To reproduce the source, verify the recorded archive SHA256, extract its crate
directory and run `patch -p2 < ../actix-http-head-timeout.patch` with the patch
beside that directory. Compare all resulting files with `actix-http/`.

Once an upstream registry release includes the fix, update the direct
requirement and all consuming lockfiles, remove the corresponding root
overrides and this vendor copy, and rerun the same regressions and CI.
