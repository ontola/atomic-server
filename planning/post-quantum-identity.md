# Post-quantum: rotatable agent identity, hybrid key wrapping

> **Status:** Direction accepted by Joep (3 Dec 2026), see Decisions. Step 1
> (hybrid key wrapping for new conversations) is built; the rest is not. Asked for by Joep after the
> factoring rumour of late November 2026 and the joint industry statement of
> 2 Dec 2026 backing the NIST post-quantum migration. NIST IR 8547 (final,
> Oct 2026, read through secondary sources only) deprecates every
> quantum-vulnerable public-key algorithm after 2030 and disallows it after
> 2035. Plan for earlier than that.

## Why now

Three things in Atomic rest on elliptic curves: who you are (Ed25519 agent
key), what a thing is called (Ed25519 signatures as resource and commit ids)
and who may read a conversation (X25519 key wrapping). None of these is
post-quantum. Two of the three have a cost that starts before any attack
exists:

- **Encryption is harvestable today.** A wrapped conversation key stored on a
  host can be kept and opened later.
- **Moving an identity must happen before the break, not after.** "Agent A is
  now agent B" is only worth something while A's signature still is. Once
  Ed25519 falls anyone can sign that statement. So the migration path has to
  ship, and be used, while the old keys are still sound.

Signatures on new commits are the one part that can wait: they cannot be
forged retroactively into a peer that already holds the history.

The larger reason is not quantum at all. `atomic:agent:{publicKey}` **is** the
key. An agent can never change its key, so a leaked secret is a lost identity,
and every device of one person holds the same secret. Fixing that gives
post-quantum as a side effect. That is the centre of this plan.

## What we have (checked against code, 3 Dec 2026)

| Thing | Today | Quantum attacker |
| --- | --- | --- |
| Agent id | `atomic:agent:{Ed25519 pubkey}` (`lib/src/identifiers.rs`); the commit verifier reads the key out of the id (`lib/src/commit.rs`) | Recovers the signing scalar from the id; can sign as anyone |
| Commit id | `atomic:commit:{Ed25519 signature}`; compact envelope stores `signer[32]`, `previousCommit[64]` as raw bytes (`lib/src/envelopes.rs`) | New commits forgeable |
| Resource id | `atomic:{signature over genesis cert}` (`lib/src/genesis.rs`, cert v1/v2) | New certs forgeable in anyone's name. An existing id stays bound to its cert (see "Old ids") |
| Conversation keys | Epoch key wrapped per member with ephemeral X25519, published `encryptionKey` on the Agent (`lib/src/conversation.rs`, `KEYRING_FORMAT = 1`) | **Opens every stored wrapper, so every past message** |
| Agent encryption key | X25519 secret = `blake3(context, vault proof)` | Recovered from the published public half |
| Vault / local DB key | Random DEK, wrapped under `blake3(context, vault proof)`; XChaCha20-Poly1305 (`lib/src/vault/secret_envelope.rs`) | Holds, see below |
| Account recovery envelope | AES-GCM under Argon2id(recovery code) or passkey PRF (`recovery.ts`, saas) | Holds (symmetric) |
| Iroh node id, QUIC | Ed25519 node key, classical key exchange (iroh 0.35) | Sync traffic harvestable; node impersonation |
| TLS | rustls 0.23 with the `ring` provider; atomic.place behind a reverse proxy | Harvestable unless the hybrid group is negotiated |
| Passkeys, Google/Apple sign-in, push (RS256), app store and Tauri updater signing | Third-party algorithms | Follows the platforms; authentication only, nothing to harvest |

**The vault proof holds, on one condition.** The proof is the deterministic
Ed25519 signature over a fixed message. Shor's algorithm yields the signing
scalar from the public key, but not the nonce prefix (the other half of the
hashed seed), so it cannot reproduce *that* signature. The KEK therefore stays
secret as long as the proof never leaves the device. Today it does not (it is
kept in agent storage and passed to WASM only). This needs a second pair of
eyes, and it is an accident of Ed25519 rather than a design: it does not carry
over to ML-DSA, whose default signing is randomised.

## Design

### 1. Agent identity v2: the id is a hash, the keys can change

```text
atomic:agent:{base64url(0x02 || blake3(inception))}     33 bytes, 44 chars
```

A v1 id decodes to exactly 32 bytes, so the two forms cannot be confused and
parsers keep accepting v1 forever (same stance as `did:ad:`).

The **inception** is a small binary record, in the style of the genesis cert:

- version byte;
- one or more signing keys, each `(algorithm tag, public key)`;
- one or more key-agreement keys, each `(algorithm tag, public key)`;
- `next`: the **hash** of a recovery key set that is not yet revealed.

The id is the hash of the inception, so it fits in an identifier whatever the
key size (an ML-DSA-65 public key is 1952 bytes, a signature 3309).

A **rotation** is a record signed by the current keys that reveals the key set
committed in `next`, installs it, and commits to a new `next`. The chain of
records is the agent's **key log**. Because `next` is only a hash, a broken
signature algorithm does not let an attacker rotate: they would need the
unrevealed keys. This is KERI's pre-rotation, and it is what makes the scheme
safe to deploy with Ed25519 still in the first key set.

What this buys beyond post-quantum:

- a leaked or lost secret is recoverable (rotate with the recovery set);
- one key per device, revocable one at a time, instead of one shared secret
  (the "delegation" that `identity-bring-along.md` names as the long-term fix);
- algorithm agility: the next change of algorithm is a rotation, not a new
  identity.

What it costs: verifying a v2 signature needs the key log, so "the public key
is in the id, no lookup" is gone. The log is small and travels with the data:
it lives on the Agent resource, a commit names the key it was signed with
(hash of the public key), and a drive carries the key logs of the agents that
wrote to it, the way it already caches agent metadata. Offline verification
keeps working; a commit from an agent whose log the peer has never seen is
rejected until the log arrives.

**Fork handling.** Two valid rotations from the same state is a conflict that a
CRDT cannot merge. Rule: the first rotation a drive's main server accepts wins
for that drive; a peer that sees a competing one flags the agent instead of
choosing. This leans on "one main server per shared drive", and makes that
server the arbiter of identity for its drive (accepted, see Decisions).

### 2. Moving a v1 agent to v2

The v1 key signs a **succession** record: "`atomic:agent:{v1}` continues as
`atomic:agent:{v2}`". Stores canonicalise v1 to v2 at the same boundary that
already rewrites `did:ad:` to `atomic:`, so ACLs, `createdBy` and membership
lists keep working without rewriting signed bytes.

A succession is only trusted if the store saw it before that store's Ed25519
cutoff (a config date, later a default). After the cutoff a v1-only signature
is rejected for new writes. This is why the path must ship early: every
succession recorded before the cutoff is one identity that survives it.

### 3. Ids that are signatures become hashes

`atomic:commit:{signature}` and `atomic:{genesis signature}` cannot hold a
3 kB signature. New ones become `blake3` of the signed bytes, with a version
byte, and the signature travels beside them (genesis cert v3, compact envelope
tag 3 with a 33-byte signer and a key id).

**Old ids.** They stay valid names forever. An existing resource id remains
bound to its cert even when the scalar is known: producing a different cert
with the same signature bytes needs a hash second preimage, not a discrete
log. (Reasoned, not yet reviewed.)

### 4. Hybrid key wrapping, first to ship

Keyring format 2 wraps each epoch key with **X-Wing** (X25519 + ML-KEM-768,
one defined combiner) instead of bare X25519. A wrapper grows from about 100
bytes to about 1.2 kB per member per epoch. Hybrid means a flaw in the young
ML-KEM code leaves us exactly as strong as today.

- The ML-KEM key pair is derived from the vault proof under a new context
  string, like the X25519 key, so every device still derives the same key and
  no new secret exists. Published as a second key on the Agent.
- (As built: the per-epoch rule is all-hybrid or all-classical.) On upgrade a
  conversation starts a new epoch in format 2. Old epochs cannot
  be saved: whatever was harvested stays harvested. The docs say so plainly;
  the app does not raise it.
- Members whose client has no format 2 key yet get a format 1 wrapper for a
  transition period, shown as such in the member list.

Independent of sections 1 to 3. Same WASM and Flutter build story as the
existing `x25519-dalek`.

### 5. Signatures, last

Hybrid: an agent's key set holds Ed25519 **and** ML-DSA-65, and a commit is
valid only if both verify. About 3.4 kB per commit against 64 bytes now, which
matters for sync and for `Tree::Envelopes`. Do not start before
`disk-storage-and-persistence-optimization.md` has dealt with full-snapshot
commits, or the signature is the smaller problem. Options to shrink later:
sign a batch (one signature over a hash chain of the drain), or FN-DSA
(666-byte signatures) once FIPS 206 is final and implemented.

### 6. Stop deriving secrets from signatures

v2 agents derive everything from one 32-byte root seed with `blake3`
contexts: signing keys, KEM keys, vault KEK. The "vault proof" stays for v1
agents only. In the browser the seed is extractable and stored wrapped by the
non-extractable device key (`lib/src/device_key.rs`), which gives up the
"signing key never leaves WebCrypto" property the proof was built for
(accepted, see Decisions).

### 7. Transport and third parties

- TLS: switch the rustls provider from `ring` to `aws-lc-rs` (already in the
  lockfile at 1.17) to get the `X25519MLKEM768` group for outbound and for
  self-hosted inbound. Verify what atomic.place and atomicdata.dev negotiate
  today at the proxy.
- Iroh: follow upstream; record which release brings a post-quantum handshake.
  Until then, sync over Iroh is the one channel where plaintext drive content
  is harvestable in transit.
- Tauri updater (minisign, Ed25519): a forged update is code execution, but
  only once the break exists. Track Tauri; no action now.
- Fediverse `rsa-sha256`, Google/Apple RS256, FCM, passkeys: follow the
  platforms.

## Libraries (crates.io, 3 Dec 2026)

| Crate | Version | Note |
| --- | --- | --- |
| `ml-kem` (RustCrypto) | 0.3.4 | FIPS 203; pure Rust, builds to WASM |
| `x-wing` (RustCrypto) | 0.1.1 | X25519 + ML-KEM-768 combiner |
| `ml-dsa` (RustCrypto) | 0.1.2 | FIPS 204 |
| `slh-dsa` (RustCrypto) | 0.1.0 | Hash-based; candidate for the recovery key set |
| `aws-lc-rs` | 1.19.0 | FIPS-validated ML-KEM; C, not for WASM |
| `libcrux-ml-kem` / `-ml-dsa` | 0.0.12 | Formally verified; pre-release numbering |

All pre-1.0. Audit status per crate is not checked yet and decides whether
ML-DSA can ever be the *only* signature; hybrid makes it not matter for now.

## Order of work

- [ ] **0. Cheap and now**
  - [ ] Test that pins the invariant: the vault proof is never serialised into
        a request, a commit, a log line or Sentry.
  - [ ] Check which TLS group atomic.place, atomicdata.dev and a self-hosted
        server negotiate; switch rustls to `aws-lc-rs` if needed.
  - [ ] Second review of the two reasoned claims (vault proof, old ids).
- [x] **1. Hybrid key wrapping** (section 4): Rust, WASM, Flutter bridge (it
      gets it through `atomic_lib`), golden vectors, docs. Uses the RustCrypto
      `x-wing` 0.1.1 crate. New conversations are hybrid when every member
      has published a `hybridEncryptionKey`.
  - [ ] Upgrade of existing conversations: a new epoch in format 2. Waits for
        epoch rotation (`encrypted-conversations.md`, Next).
  - [ ] Member-list indicator for members who only hold a classical key.
  - [ ] The Flutter app does not publish `hybridEncryptionKey` (it does not
        publish `encryptionKey` either); a Flutter-only agent keeps a
        conversation classical.
- [ ] **2. Agent v2** (sections 1, 2, 6): inception and rotation records with
      golden vectors, key log on the Agent resource, verifier, succession from
      v1, canonicalisation, recovery flow in the account service. Spec in
      `docs/src/identifiers.md` and `docs/src/agents.md` first.
- [ ] **3. Hash ids** (section 3): genesis cert v3, envelope tag 3. Can ride
      with step 2.
- [ ] **4. Hybrid signatures and the Ed25519 cutoff** (section 5).

Steps 1 and 2 are independent. Step 1 is days; step 2 is the large one and
touches every client.

## Decisions (Joep, 3 Dec 2026)

1. **The user holds the recovery key set.** The pre-committed next keys come
   from the user's own recovery material (recovery code, as today). The
   account service never holds a key that can rotate an identity; it may store
   the recovery set only as ciphertext it cannot open, like the recovery
   envelope now.
2. **Fork rule.** The first rotation a drive's main server accepts wins for
   that drive. Other peers do not choose; they flag the agent.
3. **One root seed.** All keys of a v2 agent derive from it; in the browser it
   is wrapped by the device key. No signature-as-secret for v2.
4. **No Ed25519 cutoff date yet.** Build the succession path first. The cutoff
   becomes a default setting that a self-hoster may move.
5. **No per-device keys in the first version.** One key set per agent; the
   inception format already allows several keys, so devices can follow.
