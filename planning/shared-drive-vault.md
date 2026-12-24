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

## Client

`host::shared_vault::client` runs the pairing and one pass at a time per drive,
`exchange` carries the pairing over an app stream.

- [x] Persist pairing pins before `POST /rekey`, so a lost answer locks nobody
  out. Keep the union of old and new writers until the answer is in.
- [x] `already_stored` means the number is taken by other bytes. Drop the
  receipt, never confirm, and seal again under the next number.
- [x] Under a new key the owner first reads what writers stored just before
  the rotation, with the earlier key. Every device forgets its export cursors,
  so what the first checkpoint lacks is sent again.
- [x] The owner can go on alone: `exchange::invite` with `replace` and no other
  writers. A dialled device that fails stops it, so nobody is dropped by
  accident.
- [x] Taking away the right to write the drive does not by itself close the
  vault. A new key needs a signed enrollment and answer from every writer who
  stays, for that epoch, so no pass can rotate by itself. Each pass on the
  device the owner paired from reports them (`SyncReport::former_writers`) and
  the owner must pair again with `replace`. What a person already received
  stays readable to them.
- [ ] Another device of the owner does not know who takes part, so it reports
  nobody, and a device whose list is out of date can name someone who is out.
- [ ] Until the owner opens the app after a rotation, other writers cannot
  store anything: their edits stay local and pending.
- [ ] A restored or copied database shares its lane with the original. Neither
  reads the other's segments. It needs a new lane, which takes a new pairing.

## Before rollout

- [ ] An issued presigned URL can live until it expires. Test that a late PUT
  after a rotation cannot replace confirmed bytes.
- [ ] Review attribution and untrusted writers. A shared key alone cannot
  prove which writer made a change. Test concurrent publishers, conditional
  PUT and immutable reservations against an actual object store.
- [ ] Integrate the Flutter host, scoped object listings and opaque push.
  Keep live audio, video and urgent alarms independent of delayed hints.
  Measure Android UID traffic including HTTP, listings and wakeups on two
  phones over 24 idle hours, then repeat with edits and network changes.
