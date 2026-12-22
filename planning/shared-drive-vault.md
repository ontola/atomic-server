# Shared Cloud Vault for small, infrequent edits

This native experiment targets a family log with two mutually trusted writers.
The hosted service currently authorizes one owner. Keep this opt-in and off
the production path until the server and clients implement the same contract.

## Native experiment

- [x] Pair independently signed agents. Pin the creator, drive and current
  epoch outside the bucket. Require an explicit selection of signed enrollment
  requests from existing writers. Keep both requests and grants off the bucket.
- [x] Use a fresh drive key and random storage namespace per membership change.
  Reuse Atomic's hybrid keyring and encrypted Vault packs. Keep agent profiles
  and private drives out of shared exports.
- [x] Pull before sending local changes. Keep an exclusive device lane across
  restarts and use a single publisher for checkpoints. Retry failed writes
  without committing the upload cursor early.
- [x] Trigger reconciliation on opens, changes, reconnects and hints. An idle
  session does no work. Local state also survives a missed hint.

Run `cargo test -p atomic_lib --features db-redb,iroh,discovery --lib shared_vault -- --nocapture`.
The tests print sealed object sizes. They exclude transport, listings and push.

## Before enabling hosted sync

- [ ] Bind each authorized account to its devices and allowed operations.
  Require a signed membership revision and compare-and-swap on the current
  epoch. Persist the accepted revision and grant in protected storage.
  Never derive trust from a mutable writer list or an unverified push.
- [ ] Require immutable, authenticated lane writes and one designated publisher
  device. Reject repeated object names with different contents. Confirm a
  durable upload before advancing local state. Reconcile ambiguous timeouts.
  A shared data key alone cannot prove which member wrote a pack.
- [ ] Stop old-epoch writes and URL issuance when revoking a device. Reconcile
  pending edits, publish a fresh checkpoint, give only remaining writers the
  new grant, and retire the old namespace. Rotation cannot erase old copies.
  Define recovery for an offline writer before pruning history.
- [ ] Replace full listings with a compact heads response and scoped listing
  on change. Send a content-free hint after publication. Coalesce hints, batch
  local writes, retry with backoff and refresh on resume. The service can
  observe timing, sizes and account membership.
- [ ] Integrate with the Flutter host and test on two separately signed-in
  phones. Keep live audio, video and time-critical alarms independent of
  delayed push. Compare Android UID bytes and wakeups over 24 hours with
  screens off, then repeat with edits, network transitions and missed hints.
  Target roughly 1 MB per phone per idle day, including transport overhead.
