{{#title Atomic Data Agents - Users and identities }}
# Atomic Agents

Atomic Agents are used for [authentication](./authentication.md): to set an identity and prove who an actor actually is.
Agents can represent both actual individuals, or machines that interact with data.
Agents are the entities that can get write / read rights.
Agents are used to sign Requests and [Commits](commits/intro.md) and to accept [Invites](invitations.md).

## Design goals

- **Decentralized**: Atomic Agents can be created by anyone, at any domain
- **Easy**: It should be easy to work with, code with, and use
- **Privacy-friendly**: Agents should allow for privacy friendly workflows
- **Verifiable**: Others should be able to verify who did what
- **Secure**: Resistant to attacks by malicious others

## The Agent model

_url: https://atomicdata.dev/classes/Agent_

An Agent is a Resource with its own URL.
When it is created, the one creating the Agent will generate a cryptographic (Ed25519) keypair.
It is _required_ to include the [`publicKey`](https://atomicdata.dev/properties/publicKey) in the Agent resource.
The [`privateKey`](https://atomicdata.dev/properties/privateKey) should be kept secret, and should be safely stored by the creator.
For convenience, a `secret` can be generated, which is a single long string of characters that encodes both the `privateKey` and the `subject` of the Agent.
This `secret` can be used to instantly, easily log in using a single string.

The `publicKey` is used to verify commit signatures by that Agent, to check if that Agent actually did create and sign that Commit.

## Creating an Agent

An Agent is identified by an `atomic:agent:{publicKey}` identifier derived from its public key. The legacy `did:ad:agent:{publicKey}` spelling is accepted forever and names the same agent.
When a client generates a keypair, the public key immediately determines the Agent's subject, without needing to register it on a server first.
See the [DID specification](did.md) for details on how agent DIDs work and are resolved.

One way to start using your Agent is by accepting an [Invite](invitations.md) with your public key.
The server will derive the `atomic:agent:` identifier and grant the requested rights.
Alternatively, you can host an [Atomic Server](https://crates.io/crates/atomic-server) and use the `/setup` invite to configure the root Agent.

## Replacing the key of an Agent (experimental)

> **Experimental.** AtomicServer and the libraries can read and check what is described here, but not make it, and they do so only when told to. The format can still change. Do not build on it yet.

An Agent is named after its first key, so whoever gets hold of that key is that Agent from then on. A **key log** lets the owner move to a new key and keep the identifier. An Agent without a key log works exactly as described above.

The owner publishes the log in two steps. First they **seal** the Agent: they sign a record with the first key that holds a hash of their next keys. The next keys themselves stay secret and off the device. Later, when a key was lost or stolen, they publish a **rotation**: a record that shows those next keys, is signed by them, and holds the hash of the keys after that. Somebody who stole the current key cannot do this, because they do not have the keys that the hash was made of.

### Records

A log is one seal and then zero to 64 rotations, one after the other, without anything in between. Its size is at most 347,185 bytes.

```text
seal      0x01  agent[32]  next[32]  day_one[48]                  ed25519[64]
rotation  0x02  prev[32]   keys[1984]  next[32]   ed25519[64]  ml_dsa_65[3309]
```

| Field | Meaning |
| --- | --- |
| `agent` | The Ed25519 public key in the Agent's identifier. |
| `next` | The hash of the keys that the next rotation must show: BLAKE3 in `derive_key` mode with the context `atomic-agent 2027 next key set`, over `keys`. |
| `day_one` | The first private key, encrypted by the owner for themselves. Nobody else can check or use it. |
| `prev` | The BLAKE3 hash of the record before this one, from its type byte up to its signatures. |
| `keys` | An Ed25519 public key (32 bytes) and an ML-DSA-65 public key (1952 bytes). |
| `ed25519`, `ml_dsa_65` | Signatures over the bytes `atomic-agent-log/v1\n`, followed by the record from its type byte up to its signatures. ML-DSA uses an empty context. |

ML-DSA is a signature scheme that a quantum computer cannot break. It is used for replacing a key only. Commits and requests are still signed with Ed25519.

### Checking a log

1. The first record is a seal, and `agent` is the key in the Agent's identifier. Its signature is made with that key. There is no second seal.
2. In each rotation `prev` is the hash of the record before it, and the hash of `keys` is the `next` of that record.
3. Both signatures of a rotation are made with the keys that the rotation shows. The key that is replaced does not sign: it may be lost, and if it was stolen its signature says nothing.
4. Ed25519 signatures are checked strictly: points of small order and other spellings of the same signature are refused.
5. A log with a record of an unknown type is invalid from there on. An application that holds such a log refuses new signatures of the Agent until it is updated, and does not go back to an older key. It does not accept such a log from others, because it cannot check who added the record.

The Ed25519 key in the last rotation, or the one in the identifier when there is none, is the **current key**. All keys in the log are **known keys**.

- Somebody who wants to do something now, such as sign in, submit a Commit or invite somebody, needs the current key.
- To tell who signed something in the past, such as an entry in the history or a [genesis certificate](identifiers.md#genesis-certificate-layout), every known key counts. That does not prove when it was signed: whoever stole a key can also sign with it later. The [history attribution](commits/versioning.md) says `key_replaced` for such a signature.
- A deletion that is signed with a replaced key is refused, except when a device passes it on during a sync and the Agent of that device may itself write to the Drive with a current key. Such a deletion may have been signed before the key was replaced, on a device that was offline.

### Keeping and passing on logs

A log only grows. An application replaces the log it has by one that starts with the same bytes and has more records. It ignores one that is shorter. It refuses one that disagrees, and keeps the one it had.

#### Who may bring a log

Anybody can extend nothing but their own log, so an extension may come from anyone. Anyone can also make a new Agent with a log, so the first log of an Agent is stored only when:

- that Agent brings it while signing in with the key that the log ends with, and the application knows the Agent: a resource names them in `read`, `write` or `append`, it has their profile, or they may put a Drive there;
- or it comes with a Drive from somebody who may write to that Drive.

When a log is extended, sessions that were opened with a key that it replaces end.

Logs are public. They travel in the [`AGENT_LOG`](websockets.md#agent_log-0x3a) frame, in Cloud Vault backups of a Drive that the Agent may read or write, and over HTTP:

```text
GET /agent-log?agent=atomic:agent:{publicKey}
```

The answer is the log as bytes (`application/octet-stream`), to anyone, without signing in. It is a 404 when the server has no log of this Agent or does not accept logs.

An AtomicServer accepts logs when it is started with `--accept-agent-logs` (`ATOMIC_ACCEPT_AGENT_LOGS=true`). Without it a server stores, sends and serves no logs, but a log that it already has still counts.

### Certificates of an Agent with a replaced key

A genesis certificate names the key that signed it, and the creator of a resource is read from that. When the key was replaced, it no longer is the key in the Agent's identifier. Version `0x03` of the certificate therefore has the 32 bytes of the Agent's identifier directly after `signerPubKey`. Everything else is as in version `0x02`. It is valid only when `signerPubKey` is a known key of that Agent, and differs from the key in the identifier. A certificate of version 1 or 2 names the Agent whose identifier holds the signing key, also when that key was replaced.

Test vectors are in [`lib/src/agent_log/vectors.json`](https://github.com/ontola/atomic-server/blob/develop/lib/src/agent_log/vectors.json).
