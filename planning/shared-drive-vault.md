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
  Filter agent profiles on shared import and export. Only the owner's devices
  publish checkpoints.
- [x] Request upload URLs with `Prepared::upload_request`, which names the bytes
  by hash. Check the returned key, PUT the bytes with the returned headers and
  confirm the upload. For checkpoints publish coverage
  before calling `Prepared::confirm`. Drop a failed receipt and retry with
  fresh state. Queue changes during this pass for the next one.

Run `cargo test -p atomic_lib --features db-redb,iroh,discovery --lib vault::`.
The control-plane HTTP test exercises two independent account sessions,
the native pairing API, a checkpoint, a writer's update and revocation.

## Client

`host::shared_vault::client` runs the pairing and one pass at a time per drive,
`exchange` carries the pairing over an app stream.

### Who takes part

- [x] The writers of a drive share one key per drive (decided 31 Dec 2026).
- [x] Persist pairing pins before `POST /rekey`, so a lost answer locks nobody
  out. Keep the union of old and new writers until the answer is in, with the
  account handle of each.
- [x] The owner can go on alone: `exchange::invite` with `replace` and no other
  writers. A dialled device that fails stops it, so nobody is dropped by
  accident.
- [x] A pass on the owner's device starts with `POST /writers/remove` for the
  writers who may no longer write the drive. It does the same afterwards, for a
  removal the pass brought. A request that fails stops the pass. The device
  remembers who it did this for until the next pairing, so a pass without news
  stays one request. What such a writer had confirmed stays.
- [x] They still hold the key, and what they received stays readable to them. A
  new key needs a signed answer from every writer who stays, so no pass can
  rotate by itself. `SyncReport::former_writers` names them until the owner
  pairs again with `replace`.
- [x] The owner's other devices in the pairing get the roster (`Message::Roster`)
  with the drive as the inviting device has it. So any of them can do the
  above, and one that is behind does not take a paired writer for a former one.
  A device that missed the message syncs and names nobody new.
- [ ] A device of the owner that was not in the latest pairing has an old list
  and may have old rights. Its pass fails on the key epoch, but the removal
  comes first: it can close the vault to someone who was let in again since.
  They then have to pair again; nothing is lost.

### Lanes and uploads

- [x] One lane per install and vault, from `vault::lane::begin_lane`, the same
  as the personal backup and shared with it. It is asked with the heads of
  `GET /state`, and again with those of the listing, before anything is
  imported or sealed. A copied or restored database gets a fresh lane, keeps
  what it knows and reads the earlier lane from there on.
- [x] A writer registers a lane the service does not have for it with
  `POST /lanes`. The link remembers the lane and epoch. After an upload that
  failed it registers again, as an account keeps a limited number of lanes.
- [x] The sealed bytes of a segment are on disk (`outbox.rs`) before the first
  request that names them. The next pass sends the same bytes under the same
  number, before the lane is compared with the heads. It drops them under
  another key epoch or lane, and the next export has the changes again.
- [x] `already_stored` with an object id: these bytes are stored. With the nil
  id: the number stands for other bytes. A segment then goes to a fresh lane, a
  checkpoint to the next number. A number the heads count and the service would
  hand out again was pruned; it is left as well.
- [x] A segment that cannot be sent does not keep out what others wrote.
- [x] A checkpoint claims the segments this database read or wrote. One that
  follows a checkpoint this database did not read claims nothing. Checkpoints
  that nothing contains are read one per pass (`unsuperseded_checkpoints`).
- [x] Under a new key the owner first reads what writers stored just before
  the rotation, with the earlier key. Every device forgets its export cursors,
  so what the first checkpoint lacks is sent again.
- [ ] Until the owner opens the app after a rotation, other writers cannot
  store anything: their edits stay local and pending.
- [ ] An older checkpoint under an earlier key that nothing contains cannot be
  read any more. Until a device that holds it publishes the next checkpoint, a
  pass without news is two requests.
- [ ] Two agents that take turns on one device share its lane, which the service
  keeps for one account.

## Before rollout

- [x] Run the ignored `real_service` tests in `exchange.rs` against the service.
  Test there that a late PUT cannot replace confirmed bytes. Done against a
  local MinIO; check the signed `content-md5` on the production store too.
- [ ] Review attribution and untrusted writers. A shared key alone cannot
  prove which writer made a change. Test concurrent publishers, conditional
  PUT and immutable reservations against an actual object store.
- [ ] Integrate the Flutter host, scoped object listings and opaque push.
  Keep live audio, video and urgent alarms independent of delayed hints.
  Measure Android UID traffic including HTTP, listings and wakeups on two
  phones over 24 idle hours, then repeat with edits and network changes.
