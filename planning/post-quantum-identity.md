# Post-quantum: rotatable agent identity, hybrid key wrapping

> **Status:** Direction accepted by Joep (3 Dec 2026), see Decisions. Step 1
> (hybrid key wrapping for new conversations) is built; the rest is not. Step
> 2 is worked out in [`agent-key-rotation.md`](./agent-key-rotation.md) (1 Jan
> 2027), which replaces sections 1, 2 and 6 below where they differ. Asked for
> by Joep after the factoring rumour of late November 2026 and the joint
> industry statement of 2 Dec 2026 backing the NIST post-quantum migration.
> NIST IR 8547 (final, Oct 2026, read through secondary sources only)
> deprecates every quantum-vulnerable public-key algorithm after 2030 and
> disallows it after 2035. Plan for earlier than that.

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
| Iroh node id, QUIC | Ed25519 node key. Since iroh 1.7 the default build includes the hybrid X25519MLKEM768 key exchange (feature `tls-ring-ml-kem`, on in our build; not measured on a connection) | Node impersonation; traffic harvestable only where the exchange falls back to X25519 |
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

### 1. Agent identity: the keys can change

Worked out in [`agent-key-rotation.md`](./agent-key-rotation.md). In short: an
agent commits to the hash of its next key set, and only somebody who can reveal
that set can replace the key. What changed from the December text:

- Existing agents keep their id and get a key log. A new id plus a succession
  record would rest on the same Ed25519 signature, so it would protect nothing
  more, and every place that compares agents would have to know both ids.
- The newly revealed keys sign a rotation, not the current ones.
- The root seed is never on a device. With the root there, a thief would also
  have the next keys.
- The log has its own storage and is not a property on the Agent resource.

New agents whose first key set holds a post-quantum key do need an id that is a
hash, because such a key does not fit in an id:

```text
atomic:agent:{base64url(0x02 || blake3(inception))}     33 bytes, 44 chars
```

The **inception** is a small binary record with the first key set and the hash of
the next one. An id of today decodes to 32 bytes, so the two forms cannot be
confused. This ships with section 5.

### 2. The Ed25519 cutoff

A seal (the first record of a key log) is signed with Ed25519, so it is only
trusted if the store saw it before that store's cutoff (a config date, later a
default). After the cutoff an agent without a log can no longer write. This is
why saving a recovery code must ship early: every seal recorded before the cutoff
is one identity that survives it.

### 3. Ids that are signatures become hashes

`atomic:commit:{signature}` and `atomic:{genesis signature}` cannot hold a
3 kB signature. New ones become `blake3` of the signed bytes, with a version
byte, and the signature travels beside them (genesis cert v4, compact envelope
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

Everything after an agent's first key is derived from a seed with `blake3`
contexts: signing keys, KEM keys, vault KEK. The vault proof stays for what was
encrypted under the first key. While the daily signing key is still Ed25519 the
browser can keep it in WebCrypto, non-extractable, as now. Only a daily ML-DSA
key needs the seed stored readable and wrapped by the device key
(`lib/src/device_key.rs`; accepted, see Decisions).

### 7. Transport and third parties

- TLS: switch the rustls provider from `ring` to `aws-lc-rs` to get the
  `X25519MLKEM768` group for outbound and for self-hosted inbound. Since
  January 2027 `aws-lc-rs` is not in the lockfile any more: two crypto
  libraries in one app were only bigger. So switch everything at once, iroh
  (`tls-aws-lc-rs`) included. Verify what atomic.place and atomicdata.dev negotiate
  today at the proxy.
- Iroh: 1.7, in use since December, has the post-quantum key exchange in its
  default build. Still to do: a test that a connection between two of our nodes
  really negotiates it.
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
- [ ] **2. Replaceable agent keys** (sections 1, 2, 6): steps A to C in
      [`agent-key-rotation.md`](./agent-key-rotation.md).
- [ ] **3. Hash ids** (section 3): genesis cert v4, envelope tag 3. Certificate
      v3 is the one in step 2. Ships with step 4.
- [ ] **4. Hybrid signatures and the Ed25519 cutoff** (section 5).

Steps 1 and 2 are independent. Step 2 is the large one and touches every client.

## Decisions (Joep, 3 Dec 2026)

1. **The user holds the recovery key set.** The pre-committed next keys come
   from the user's own recovery material (recovery code, as today). The
   account service never holds a key that can rotate an identity; it may store
   the recovery set only as ciphertext it cannot open, like the recovery
   envelope now.
2. **Fork rule.** The first rotation a drive's main server accepts wins for
   that drive. Other peers do not choose; they flag the agent.
3. **One root seed.** All keys of a v2 agent derive from it; in the browser it
   is wrapped by the device key. No signature-as-secret for v2. (Refined in
   `agent-key-rotation.md`: a device holds the seed of the current key, never the
   root, because the root also gives the next keys.)
4. **No Ed25519 cutoff date yet.** Build the succession path first. The cutoff
   becomes a default setting that a self-hoster may move.
5. **No per-device keys in the first version.** One key set per agent; the
   inception format already allows several keys, so devices can follow.
