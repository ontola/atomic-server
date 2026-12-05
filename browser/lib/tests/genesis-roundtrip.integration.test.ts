import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startServer, type ServerHandle } from './server-fixture.js';
import { Store } from '../src/store.js';
import { Agent } from '../src/agent.js';
import { JSCryptoProvider } from '../src/CryptoProvider.js';
import { server } from '../src/ontologies/server.js';
import { core } from '../src/ontologies/core.js';
import { identifierBody, isAtomicIdentifier } from '../src/subject.js';

/**
 * Round-trip proof for cert-minting-at-creation: a drive whose `did:ad:` was
 * minted from a browser-built genesis certificate must be ACCEPTED by a live
 * atomic-server via its cert path (Path 1). Runs the real Store + real fetch
 * (no mocks) against a server started by `server-fixture.ts`.
 *
 * It used to live in `src/` and return early when nothing listened on :9883,
 * so the unit run passed it without asserting and the integration run never
 * picked it up. Here a missing server binary fails the run, like every other
 * integration test.
 */
let handle: ServerHandle;
let SERVER: string;
const openStores: Store[] = [];

beforeAll(async () => {
  handle = await startServer();
  SERVER = handle.serverUrl;
}, 120_000);

afterAll(async () => {
  for (const store of openStores) {
    store.disconnect();
    store.setServerConnected(false);
  }

  await handle?.stop();
});

describe('genesis cert round-trip against a live server', () => {
  it('a browser cert-minted drive genesis is accepted by the server', async () => {
    const store = new Store({ serverUrl: SERVER });
    openStores.push(store);
    store.setServerConnected(true);

    const keys = await Agent.generateKeyPair();
    const agentDID = `did:ad:agent:${keys.publicKey}`;
    store.setAgent(new Agent(new JSCryptoProvider(keys.privateKey), agentDID));

    const drive = await store.newResource({
      isA: server.classes.drive,
      noParent: true,
      propVals: {
        [core.properties.name]: 'cert-roundtrip test',
        [core.properties.write]: [agentDID],
        [core.properties.read]: [agentDID],
      },
    });

    // Minted from a cert, from birth, and the cert verifies against the DID.
    expect(isAtomicIdentifier(drive.subject)).toBe(true);
    const propval = drive.get(
      'https://atomicdata.dev/properties/genesis',
    ) as string;
    expect(propval).toBeTypeOf('string');
    const { decodeGenesisCert, verifyGenesisCert } =
      await import('../src/genesis.js');
    const { decodeB64 } = await import('../src/base64.js');
    const cert = decodeGenesisCert(decodeB64(propval));
    expect(await verifyGenesisCert(cert, identifierBody(drive.subject)!)).toBe(
      true,
    );

    // The real gate: POST the genesis to the live server. If the server's
    // cert verification (Path 1) rejected it, this would throw / drain-fail.
    const result = await drive.save();
    expect(['posted', 'persisted']).toContain(result);

    // Definitive proof it crossed to the server: fetch it back as the owner.
    const fresh = new Store({ serverUrl: SERVER });
    openStores.push(fresh);
    fresh.setServerConnected(true);
    fresh.setAgent(store.getAgent()!);
    const fetched = await fresh.getResource(drive.subject);
    expect(fetched.error).toBeUndefined();
    expect(fetched.get(core.properties.name)).toBe('cert-roundtrip test');
  }, 30_000);
});
