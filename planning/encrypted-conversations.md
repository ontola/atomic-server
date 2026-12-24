# Encrypted conversations

Direct messages and group chats between agents, end-to-end encrypted
whoever hosts them. The host stores ciphertext, and still authorizes every
write, because everything authorization needs stays readable.

## What exists (first version)

- [x] `atomic_lib::conversation`: agent encryption keys, the keyring, sealing
      and opening messages, report-by-reveal of one message key.
- [x] WASM exports `conversationEncryptionKey`, `conversationHybridKey`,
      `conversationAddEpoch`, `conversationSeal`, `conversationOpen`.
- [x] Ontology `conversations` (`lib/defaults/conversations.json`):
      `Conversation`, `SealedMessage`, `encryptionKey`, `hybridEncryptionKey`,
      `conversationKeys`, `sealed`, `conversations`.
- [x] `GET /conversations`: the conversations on this server the requester is
      in, found through the reference index on `read`.
- [x] App: Messages panel in the sidebar, "Message" on every avatar menu, a
      New message dialog that takes an agent DID, the conversation page.
- [x] The app publishes the signed-in agent's `encryptionKey` and
      `hybridEncryptionKey` at start.
- [x] Hybrid key wrapping (X-Wing), see Keys.

## Model

- A **Conversation** is a drive of its own (`isA` `[Conversation, Drive]`),
  never inside someone's private drive or a team drive. Members get `read`
  and `append`, and nobody has `write`: a `write` on the drive would reach
  every message in it. The server grants a DID resource's creator `write` at
  genesis, so the creator removes it in a second commit. Each message sets
  `write` to its author only, so nobody can edit or replace someone else's
  ciphertext. The price: the keyring and members can't change yet, which
  epoch rotation will need (see Next).
- It is listed in the creator's private drive under `conversations`, not
  `drives`, so it never shows up as a workspace. The other members find it
  through `/conversations`; it joins their own list when they open it from an
  avatar menu or the New message dialog.
- Live updates: the conversation is a drive, so a `SUB` on it gets drive
  fan-out. The app holds one with `Store.subscribeLive` while the page is open
  (the same method as PR 1949, copied verbatim so the two merge cleanly).

## Keys

- **Agent keys**: two, both derived from the vault proof. The first is X25519, `blake3::derive_key("atomic 2026 agent conversation
  encryption key", vault_proof)`, where the vault proof is the agent's Ed25519
  signature over the fixed vault message (`helpers/managed/vault.ts`). Every
  device of the agent derives the same key, so a restored identity reads every
  past conversation. The public half is `encryptionKey` on the Agent. The second
  is an X-Wing key (X25519 + ML-KEM-768), whose 32-byte seed is
  `blake3::derive_key("atomic 2026 agent conversation hybrid key", vault_proof)`;
  its 1216-byte public half is `hybridEncryptionKey` on the Agent.
- **Keyring** (`conversationKeys`, JSON): one random 32-byte key per epoch,
  wrapped to each member and bound to the member and the epoch. A wrapper is
  either classical (ephemeral X25519 exchange, BLAKE3 KDF, XChaCha20-Poly1305,
  about 210 bytes of JSON) or hybrid (an X-Wing encapsulation to the member's
  `hybridEncryptionKey`; `kem` carries the 1120-byte ciphertext, `ephemeral` is
  empty; the KEK is a BLAKE3 KDF over the shared secret, the ciphertext, the
  recipient's hybrid key and the binding; about 1.7 kB of JSON).
- **Per-epoch rule.** An epoch is hybrid when every member has a
  `hybridEncryptionKey`, otherwise all of its wrappers are classical: a mixed
  epoch is only as strong as its weakest wrapper. A hybrid key that does not
  parse is an error, never a silent fallback. `Keyring.format` is 2 once any
  epoch holds a hybrid wrapper and 1 otherwise, so a keyring of classical
  epochs is byte-for-byte what old clients wrote. A client that only knows
  format 1 refuses a format 2 keyring as a whole, also its classical epochs.
- **Existing conversations stay as they are.** A new epoch is the only place a
  hybrid wrapper can appear, and epoch rotation has no write path yet (see
  Next). Old epochs cannot be saved either way: what was harvested stays
  harvested.
- **Sealed message** = base64url(version | epoch (4 BE) | message id (16) |
  nonce (24) | ciphertext). The per-message key is derived from the epoch key
  and the random message id (the DID subject is unknown before signing). The
  associated data is the header plus the conversation subject, so a message
  can't be replayed into another conversation.
- The payload is JSON `{text, replyTo?}`: what a `Message` carries in the
  clear.

## What the host sees

Members, who posts and when, message counts and sizes, key epochs. Not the
text. Server search, AI and previews don't work on conversations; that is the
price.

## Why not MLS

MLS needs one total order for group changes, per-device keys, and state that
can't be lost. Atomic is offline-first with one key per agent across devices.
If it is ever needed, MLS's exporter secret becomes the epoch key and
`SealedMessage` stays as it is.

## Next

- [ ] Upgrade existing conversations to hybrid: a new epoch once every member
      has a `hybridEncryptionKey` (comes with epoch rotation, below).
- [ ] Show in the member list which members still hold only a classical key.
- [ ] Epoch rotation when members change (`Keyring::add_epoch` exists; no
      UI). Needs a way to change the keyring and ACL without a drive-wide
      `write`, such as a server rule that `write` on a Conversation does not
      reach its SealedMessages.
- [ ] Group conversations from the UI (the model already supports them).
- [ ] Encrypted attachments.
- [ ] Notifications for new messages (needs the notifier, see
      `planning/notifications.md`).
- [ ] Conversations hosted on another server than the reader's.
- [ ] Report-by-reveal on the host. The Flutter app's "Report message" sends
      the opened text and the message's subject, which the team can't verify;
      `reveal_message_key` would prove it.
- [ ] Local search over decrypted messages.
- [x] Flutter client: reading, sending, report and block. The block list is
      `blockedAgents` on the person's private drive, each item sealed with a
      key only their own agent derives (`lib/src/host/blocked.rs`).
- [ ] The web app: read and write the same block list. Until then blocking
      filters nothing in the browser or in the web views of the native app,
      which includes comments.
