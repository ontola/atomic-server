# Replaceable agent keys (pre-rotation)

> **Status:** Design of 1 Jan 2027. Step A (reading and checking logs) is built,
> and off unless a store is told to take logs. Nothing makes a log yet. Works out
> step 2 of [`post-quantum-identity.md`](./post-quantum-identity.md), whose five
> decisions (Joep, 3 Dec 2026) stand.

## What it gives you

Today an agent *is* its key: `atomic:agent:{Ed25519 public key}`. Whoever gets
hold of that key is that person from then on, and the real owner has no way to
take the identity back. A quantum computer that breaks Ed25519 would put
everyone in that position at once.

With this design a person saves a **recovery code** once. From then on:

- A stolen signing key can be replaced. The person types the recovery code, the
  app switches to a new key, and the stolen key stops working on every server
  and device that has heard of the change. The agent keeps its id, so its
  drives, rights and shared documents stay as they are.
- Somebody who only has the signing key cannot do the same. That holds for a
  thief, for a service that can open the person's account backup, and for
  somebody who computed the key with a quantum computer.
- A lost device no longer means a lost identity: the recovery code plus the
  agent id is enough to continue.

The trick is called pre-rotation and comes from
[KERI](https://trustoverip.github.io/kswg-keri-specification/). When you save
the code, the app publishes only a *hash* of your next key. Nobody can attack a
key they have only seen the hash of, and everybody can later check that the new
key is the one you promised.

## Main choice: existing agents keep their id

The December plan gave every agent a new, hash-based id and a "succession"
record saying that the old id continues as the new one. This design does not.
**An existing id stays, and gets a key log.** The id then means "the agent that
started with this key", and the log says which key it uses now.

Both routes are equally strong. A succession is signed with the old Ed25519
key, and so is the first record of a key log. After Ed25519 is broken, either
can be forged, so either has to be known to a store *before* that day. A new id
adds no protection to an agent that already exists.

It would cost a lot, though:

- Every comparison of agents (rights, `createdBy`, members, account links,
  notifications) would need to know that two ids are one person. That bug class
  has already bitten twice, with `did:ad:agent:` against `atomic:agent:` and
  with two base64 alphabets.
- Every released client refuses an agent id that is not 32 bytes
  (`validate_and_build_response` in `lib/src/commit.rs`), so a person who moved
  would disappear for everybody who had not updated. With a key log, older
  clients notice nothing until somebody actually replaces a key.

Hash-based ids are still needed for agents that are *created* with a
post-quantum key. They belong to step 4 of the post-quantum plan, together with
hybrid signatures on commits.

## The key log

A log belongs to one agent and holds one **seal** followed by zero or more
**rotations**. An agent without a log behaves exactly as today.

```text
seal      0x01  agent[32]  next[32]  day_one[48]                  ed25519[64]
rotation  0x02  prev[32]   keys[1984]  next[32]   ed25519[64]  ml_dsa_65[3309]
```

| Field | Meaning |
| --- | --- |
| `agent` | The Ed25519 key in the agent id. It signs the seal. |
| `next` | BLAKE3 hash of the key set that the next rotation must reveal. |
| `day_one` | The agent's first private key, encrypted under the recovery code. See [Old data](#old-data-stays-readable). |
| `prev` | BLAKE3 hash of the record before this one, without its signatures. |
| `keys` | The revealed key set: an Ed25519 key and an ML-DSA-65 key. |

Rules:

1. A seal is valid when `agent` is the key in the id and the signature checks.
   There is one per log and it cannot be replaced. If the current key could
   change `next`, a thief could too, and the whole scheme would be worth
   nothing.
2. A rotation is valid when `prev` matches, `keys` hashes to the previous
   `next`, and **both** signatures check against `keys`.
3. **The new keys sign a rotation, not the current key.** The December plan had
   the current key sign it. That fails in the two cases that matter: a lost key
   cannot sign, and a stolen key adds no proof. KERI has the same rule.
4. Every signature covers `atomic-agent-log/v1\n`, the record type and the
   record body, so a signature made for anything else in Atomic can never serve
   as a log record.
5. Records carry no time and no random value. Two devices that replace the same
   key with the same code write identical bytes, so that cannot cause a fork.
6. An unknown record type makes the log invalid from there on. A store that
   holds such a log (an older version after a newer one on the same data) refuses
   the agent's new writes and asks for an update. It must not fall back to an
   older key. Such a log is **not taken from anyone else**, and who offers one
   before `AUTH` is refused: a store cannot check a record it does not know, so
   anybody could add one byte to somebody's log and lock them out everywhere. For
   the same reason a later record type must reach stores that know it first.

The ML-DSA key is in the log from the first rotation although commits keep using
Ed25519. This is what makes the switch itself quantum-safe. Without it, the
moment a rotation is published somebody with a quantum computer could compute
the new Ed25519 key from it. The price is paid only when a key is replaced:
about 5.4 kB per rotation. Commits stay at 64 bytes per signature.

### Two kinds of check

Nearly every place that verifies a signature today reads the key out of the id.
Each becomes one of two calls in a new `lib/src/agent_log.rs`:

- `current_key(store, agent)`: **may this act now?** Only the newest key counts.
- `known_key(store, agent, key)`: **who signed this?** Any key in the log
  counts, and the answer says whether it is the current or a replaced one.

| Place | Check |
| --- | --- |
| `Commit::check_signature` for a commit that is being submitted | current |
| `check_signed_values` (HTTP headers, `AUTH`, replication proofs) | current |
| Issuer of an invite that is redeemed between devices (`sync/invite.rs`) | current |
| `invite_token.rs`, `calendar_feed.rs`, `host/shared_vault.rs` | current; the app signs open invites and feeds again after a replacement |
| `import_envelope_with`, history attribution | known |
| Genesis certificate v3, `repeat_genesis_is_mergeable` | known |
| Genesis certificates v1 and v2 | the key in the id, see [below](#genesis-certificate-v3) |
| Creator of a resource: Cloud Vault sharing, app leases, what a peer may supply | the agent the certificate names, if the key is known |
| Account service: sign-in by secret, account links, drive enrollment | current |
| Integration proxy in atomic-plugins (`agent_id.rs`, its own parser) | current |

A signature with a replaced key proves who signed, but not *when*. History shows
such a version as "signed with a key that was replaced later". It must not claim
that the signature dates from before the theft.

**Deletions** need their own rule. A deletion travels as the original signed
commit, so a device that was offline can receive one that was signed, in good
faith, with a key that has since been replaced. Accept it only when it is
relayed by a peer that may write to that drive with a current key. Refuse it
when it is submitted directly. That peer could make the deletion itself anyway,
so this gives nobody more power. A browser link (WebRTC) leaves such a commit out
when it comes as a live change, and takes the deletion with the next reconcile.

### Where the log lives

In a tree of its own, `Tree::AgentLogs`, keyed by the 32 bytes of the agent id.
Not as a property on the Agent resource, as the December plan had it. That
resource is a CRDT document which the holder of the *current* key may edit, and
where the last writer wins. A thief could hide the log there.

One rule for writing: a store only ever extends the log it has. A shorter log is
ignored. A log that disagrees with the one held is refused and recorded as a
conflict.

How it travels:

- **Sync and WebSocket:** a new frame and a capability, `agent-log`. A sender
  puts an agent's log before the first commit by that agent. A peer without the
  capability is sent nothing new.
- **HTTP:** `GET /agent-log?agent=`, without signing in, like `GET /genesis`.
- **Cloud Vault:** a backup of a drive includes the logs of the agents that its
  `read` and `write` name, next to their profiles.

The log is public, like the agent's public key.

**Before `AUTH`.** A server that has not heard of a replacement would refuse the
owner's new key. So somebody who replaced their key sends their log first, without
knowing whether the other side takes it. A server from before step A drops the
frame; a device from before step A closes the link, and could not have accepted
the new key either.

**Who may bring the first log of an agent.** An extension is always stored: only
the owner can make one. Agents and logs cost nothing to make, so a first log needs a
reason to be here, or anyone could fill a store:

- From that agent itself, signed in with the key that the log ends with, if the store
  knows them: something here names them in its rights, it has their profile, or they
  may put a drive here.
- Together with a drive from somebody who may write it. Logs come before the first
  copy of a drive, so for a drive that is not here yet, the sender must be somebody who
  may put it here. Naming a made-up drive gives nobody more room than they have.

One session brings at most 64 first logs, and a server counts them in its limit on
writes. Iroh has no such limit, only the 64. One consequence: a closed server refuses an
agent it never heard of who already replaced their key. So an invite has to bring that
log (step C).

**Who is sent the logs of a drive.** They tell who uses it, so only somebody who may
read the drive itself. A guest on one page gets the logs of who signed what they are
sent.

**Open sessions.** When a key is replaced, sessions that were opened with the old one
end at once (WebSocket, Iroh, WebRTC). Otherwise a stolen key would keep working for
as long as its socket stays open.

**Paired devices.** A paired device is trusted by its device id, whatever it signs in
with. So a stolen one could go on as the owner. A device that shows a replaced key, in a
link that is open or when either side connects again, is therefore unpaired. Two things
follow:

- A stolen device that *never* shows a replaced key cannot be recognised: one that
  signs in as nobody, or as another agent, after the theft looks like any other paired
  device. **Step C must unpair devices when a key is replaced**, and not wait for this.
- The owner's own devices are unpaired too if their link is open with the old key. Step C
  closes links before it announces the new key, and pairs the devices that stay again.

**Cloud Vault and the switch.** An object with logs that a device reads while it takes
none does not count as read: it reads that object again when the switch is on, and never
reports it as safe to delete. A device on a release from before step A skips the logs
and does count the object as read, also after it is updated. So **step B must write a
fresh checkpoint** from a device that holds the log: that is new to every device.

### Off by default

A store takes, sends and serves no logs until it is told to
(`Db::set_accept_agent_logs`, `ATOMIC_ACCEPT_AGENT_LOGS` on a server,
`acceptAgentLogs` in `@tomic/lib`). There are two reasons. The format gets an
outside review first, and logs that were stored before that could never be changed.
And as long as owners cannot save a code, only a thief would have a use for it:
whoever has a stolen key could seal it before the owner can. A log that a store
already has still counts when the switch is off, so turning it off never brings an
older key back.

### When two logs disagree

Only two situations can cause this: somebody seals with a stolen key before the
owner does, or the recovery code itself has leaked. Decision 2 settles it: the
first log that a drive's main server accepts wins for that drive, and other
devices warn instead of choosing.

Most free accounts have drives without a server, which that rule did not cover:

- With an atomic.place account, the account service keeps the log for the
  account and the first one it accepts counts. It decides on order only. It holds
  no key, so it cannot replace anyone's key. FOSS builds work without it.
- Without an account, each device keeps the first log it saw and warns about
  another.

So saving the code counts only when the place that decides has confirmed it. The
app says "Saved" then and not before. Otherwise two offline devices could each
show a code, and one of the two would be worthless.

## The recovery code

30 characters in groups of five, in the alphabet of the current recovery code:
140 random bits, which is out of reach for guessing also with a quantum computer,
and 10 bits that catch typing mistakes. The code *is* the root
secret. It is not a password for something stored elsewhere, so it works without
an account and without a server.

```text
code ──▶ root = seed 64 ──hash──▶ seed 63 ──hash──▶ … ──▶ seed 2 ──▶ seed 1
                                                       each seed ──▶ its Ed25519 and ML-DSA key
```

Rotation *n* uses seed *n*. A seed gives all earlier ones, by hashing, and none
of the later ones. So a device that holds seed 2 can still open what was
encrypted under seed 1, and somebody who steals seed 2 still cannot make
rotation 3. There is room for 64 replacements.

This refines decision 3 ("one root seed per agent"). Everything after the first
key still comes from one root, but **devices never keep the root**. They keep the
seed they need now. If the root were on the device, a thief would get the next
keys along with the current one and pre-rotation would protect nothing.

For the same reason, the account backup that opens by signing in holds the
current seed and never the root. The service can then open the backup, as it can
today and as the settings page says, but it can no longer take the identity for
good: the owner can always replace the key. An account may also store the code
encrypted under the person's **passkey**, which the service cannot open.

Typing the code on an infected computer gives it away. After a theft the app
therefore advises a new code along with the new key. The log needs nothing extra
for this, because `next` is only a hash. The secret on the device then also
carries the last seed of the old code, to keep old data readable.

### Old data stays readable

Three things are derived from an agent's first private key and cannot be derived
from the recovery code: the id of the private drive, the key that opens Cloud
Vault keys, and the key for encrypted conversations. `day_one` in the seal holds
that first key, encrypted under the code. With the code and the log a new device
can therefore get back to everything, with no extra file.

Consequences:

- The secret of an agent that replaced its key becomes `{v: 2, subject, seed,
  n, dayOneKey, initialDrive}`. Older versions must refuse it with a clear
  message, not read half of it.
- New encryption uses keys from the current seed. Cloud Vault keys are wrapped
  again during the replacement and the old wrappers are removed.
- In the browser the first key cannot be read back, by design. Sealing needs it
  once, so the app takes it from the account backup, or asks the person for the
  secret when there is none.

## What a person sees

**Saving the code.** One screen: the code, a button to download or print it, the
option to keep it in a passkey, and a field for the last five characters. Words:
"recovery code" and "replace your key". Never "seal", "rotation" or "log".

**Replacing the key**, under Settings > Security:

1. Type the recovery code or use the passkey. With an account, this step also
   signs out all other sessions, because a thief who can still sign in to the
   account would otherwise simply receive the new key.
2. Optionally, a new recovery code.
3. The app sends the log to every server that holds one of the person's drives
   and shows which ones confirmed. A server that has not heard of the change
   still accepts the stolen key, so the app keeps trying and says so. This is the
   pattern of revoking a limited key.
4. The app lists what was shared or changed in rights recently. Replacing a key
   does not undo what a thief already did.

**Other devices of the same person** are told that the key was replaced and ask
the person to sign in again. Edits made there in the meantime are kept: the
outbox signs when it sends, so ordinary edits simply go out under the new key. A
resource that was *created* offline is the exception, since its id is a signature
by the old key. Its certificate stays valid and the commit around it is signed
again.

**On a Cloud Vault drive, with no server,** all of this works. What differs is
who decides when two logs disagree, as described above.

## Genesis certificate v3

A certificate holds the public key of its maker, and `createdBy` is read from it
(`signer_did`). For an agent that replaced its key, that key no longer is the
agent. Version 3 therefore has the agent id next to the key. It is only written
by agents with at least one rotation, and refused when the two are equal. Versions 1
and 2 keep naming the agent whose *id* is the signing key. So a store refuses a v2
certificate by a replacement key: read as v2 it would make a second agent out of
that key. Resource ids stay 64-byte signatures, so
nothing changes for links or for finding a drive's server.

## What this does not solve

- **What a thief set up with the key** stays: rights they gave, apps they connected
  over MCP, devices they registered for notifications. Step C has to list these.
- **What a thief already read** stays read, and what was harvested from old
  encrypted conversations stays openable. Existing conversations get a new key
  only once key rotation for conversations is built
  ([`encrypted-conversations.md`](./encrypted-conversations.md)).
- **Forged commits after Ed25519 falls.** Commits are still signed with Ed25519
  until hybrid signatures. What is safe from the first seal on is the *way out*:
  the move to a quantum-safe key.
- **People without a code.** They are as vulnerable as today. Once Ed25519 is
  broken they can no longer be helped, because anyone could then seal for them.
- **A lost code.** Nobody can issue a new one. The agent keeps working with its
  current key, but that key can never be replaced again.
- **Strangers after the break.** Somebody who sees an agent for the first time
  after that day has to trust the server that hands over the log.

App agents, limited keys and node keys get no log. They are replaced by revoking
them and making a new one.

## Tried out

A throwaway Rust program (1 Jan 2027, `ml-dsa` 0.1.3, `ed25519-dalek` 3,
`blake3`) built the records above and replayed them:

- Refused: a rotation with other keys than the promised ones, a second seal, a
  rotation left out of the log, and a rotation by somebody who has the new
  Ed25519 key but not the ML-DSA key.
- Two devices with the same code wrote identical bytes, and the code plus the
  log gave back the first private key.
- Seal 177 bytes, rotation 5,422 bytes. Checking a log with one rotation took
  0.6 ms on a cloud machine. ML-DSA added about 98 kB to a small WASM file, 25 kB
  after gzip.

Step A has since put this inside Atomic, with tests over WebSocket and Iroh. Not
tried: a phone, or a real browser.

`ml-dsa` has never had an independent audit, says its own README, and had two
security advisories in January 2026, both fixed before 0.1.0. That is acceptable
here because a rotation needs the Ed25519 signature as well. It would not be if
ML-DSA stood alone.

## Order of work

Each step is one pull request per repository. The order matters, because servers
and apps must be able to *check* a log before anyone can make one.

The switch of step A may only be turned on **after the outside review**, anywhere.

- [ ] **A. Understand logs, make none.** Nobody notices this step. `atomic-saas` only
      gets its `Cargo.lock` updated.
  - [x] In this repository (2 Jan 2027): `lib/src/agent_log.rs` with fixed test
        vectors, `Tree::AgentLogs`, the two checks at every place in the table, the
        `AGENT_LOG` frame and the `agent-log` capability, `GET /agent-log`, reading
        certificate v3, logs in Cloud Vault backups and in replication between
        servers, sessions that end. [Off by default](#off-by-default). Spec in
        `docs/src/agents.md` and `docs/src/websockets.md`.
  - [ ] An outside read of the record format before B. Once somebody has saved a
        code, the format can never change.
- [ ] **B. Save a recovery code.** Turns on the switch of step A, also where the
      browser opens its database (so far that learns it from the first frame). The screen in the web app and in the shared
      Flutter package, sealing, confirmation by the server that decides, the code
      in a passkey, warnings about a conflict, a fresh checkpoint in Cloud Vault. The
      account service keeps the log of an account and decides which one came first. That
      is not in A: we run that service ourselves and can change it at any time, and the
      review can still change the format. Ships in a release after A. From
      here on people are protected, even though they cannot replace a key yet.
- [ ] **C. Replace a key.** The new secret format, the replacement screen, other
      devices that carry on, unpairing devices when a key is replaced, a browser that sends its own log before `AUTH`, an
      invite that brings the log of who made it (`accept_invite_at_server` has no
      store to look it up in), v3 certificates in `verifyGenesisCert` (TypeScript
      refuses them now, because it cannot check the key), Cloud Vault keys wrapped again, invites and calendar
      feeds signed again. The check in the integration proxy must be live before this is
      switched on. Ships switched off and is turned on one release later,
      as with `atomic:slot:` ids, so that servers in use can check the result.
- [ ] **D. Hash-based ids for new agents, hybrid commits, the Ed25519 cutoff.**
      Steps 3 and 4 of the post-quantum plan. Not worked out here.

Tests that decide whether A to C are right:

- A stolen key after a replacement: refused over HTTP, WebSocket, Iroh and WebRTC,
  for a commit, a sign-in, an invite and a deletion, also right after a restart.
- A server that hands out an old, shorter log: no device goes back to the old key.
- An agent without a log: byte for byte the same behaviour as now, also against
  the previous release.
- Offline edits, a new resource and a deletion made before the replacement arrive
  after it.
- Recovery on an empty device with only the code and the agent id, for a hosted
  drive and for a drive that is only in Cloud Vault.
- Two accounts on one device: replacing the key of one leaves the other alone.

## When the app asks for it

Decided by Joep, 1 Jan 2027: not while signing up. The app asks **once, later**,
when somebody has something to lose: when they add a second device or share a drive.
After that it is only in Settings > Security.

The reason: since October signing up shows no recovery code, because signing in is
enough to open the account backup. That keeps signing up easy, but most people then
have nothing that could replace a key.
