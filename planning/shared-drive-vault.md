# Shared Cloud Vault for small, infrequent edits

This opt-in native experiment targets a shared log with mutually trusted
writers. The service changes live in the paired control-plane branch.
Do not enable it for existing drives before recovery and mobile integration.

## Enrollment and key changes

- [x] Enroll as the drive creator. Pin the owner, drive and service-issued
  pseudonym. Fetch the current epoch from `GET /state`. A membership change
  uses the next epoch on the same enrollment, including the first share.
- [x] Exchange signed requests and responses with the selected drive writers
  over an authenticated paired channel. The conversation keyring transports
  only a one-time credential. Each writer creates an AgentSecret wrapper on
  their device, signs it together with their vault-specific account handle
  and device lane, and keeps their agent proof local. Keep pairing messages
  out of both the bucket and the service.
- [x] Submit the resulting ordinary SecretEnvelope and the complete lane
  roster to `POST /rekey` with `previous_epoch`. The service swaps all three
  in one transaction. Fetch `GET /key` and compare the pseudonym and epoch
  before opening with the same decoder as personal backup. An explicit empty
  roster and a fresh key revoke all paired accounts. Removing a wrapper alone
  cannot revoke a key or delete old copies.

## Sync

- [x] Check `Session::pending` before making any request. Signal on local
  writes, resume, reconnect or a content-free hint. Reopen after a restart.
- [x] Stage only confirmed objects from the current epoch. Supply high-water
  marks from the service including pruned and older objects. After rotation
  the owner publishes a fresh checkpoint before other writers can append.
  Filter agent profiles on shared import and export. Use one exclusive lane
  per installation and one checkpoint publisher.
- [x] Request upload URLs with `Prepared::upload_request`. Check the returned
  key, PUT the bytes and confirm the upload. For checkpoints publish coverage
  before calling `Prepared::confirm`. Drop a failed receipt and retry with
  fresh state. Queue changes during this pass for the next one.

Run `cargo test -p atomic_lib --features db-redb,iroh,discovery --lib vault::`.
The control-plane HTTP test exercises two independent account sessions,
the native pairing API, a checkpoint, a writer's update and revocation.

## Before rollout

- [ ] Persist pairing pins, handle interrupted rotation and a lost upload
  acknowledgement, reconcile offline edits before pruning, and test recovery
  from an old epoch. An issued presigned URL can live until it expires.
- [ ] Review attribution and untrusted writers. A shared key alone cannot
  prove which writer made a change. Test concurrent publishers, conditional
  PUT and immutable reservations against an actual object store.
- [ ] Integrate the Flutter host, scoped object listings and opaque push.
  Keep live audio, video and urgent alarms independent of delayed hints.
  Measure Android UID traffic including HTTP, listings and wakeups on two
  phones over 24 idle hours, then repeat with edits and network changes.
