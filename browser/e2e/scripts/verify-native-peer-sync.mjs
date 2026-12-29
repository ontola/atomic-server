/* eslint-disable no-shadow -- Playwright callbacks run in a separate browser realm. */
// A native node and a browser sync a drive over real WebRTC: atomic_lib's
// `webrtc_peer` example on one side, the real BrowserPeerSync with WASM and
// OPFS in Chromium on the other. No AtomicServer runs; data requests fail.
//
//   cargo build -p atomic_lib --features webrtc --example webrtc_peer
//   (atomic-saas) cargo run --example peer_signaling
//   ATOMIC_PEER_SIGNALING_URL=ws://127.0.0.1:6791/webrtc-signal \
//     node browser/e2e/scripts/verify-native-peer-sync.mjs
//
// Requires built WASM (`pnpm --filter @tomic/data-browser build:wasm`).
import { chromium } from '@playwright/test';
import { createServer } from 'vite';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const signalingUrl = process.env.ATOMIC_PEER_SIGNALING_URL;
if (!signalingUrl)
  throw new Error(
    'Set ATOMIC_PEER_SIGNALING_URL to the running SaaS signaling endpoint',
  );
const binary =
  process.env.ATOMIC_NATIVE_PEER ??
  join(root, 'target/debug/examples/webrtc_peer');
const NAME = 'https://atomicdata.dev/properties/name';
const DRIVES = 'https://atomicdata.dev/properties/drives';
const DESCRIPTION = 'https://atomicdata.dev/properties/description';
const FILE_BYTES = 2_000_000;
/** Who makes the offer depends on random ids: reconnect until both did. */
const MAX_RECONNECTS = 12;

/** The example, one JSON answer per command. */
function startNative() {
  const folder = mkdtempSync(join(tmpdir(), 'atomic-native-peer-'));
  const portal = new URL(signalingUrl);
  portal.protocol = portal.protocol === 'wss:' ? 'https:' : 'http:';
  const child = spawn(binary, [folder, portal.origin], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const waiting = [];
  createInterface({ input: child.stdout }).on('line', line =>
    waiting.shift()?.resolve(JSON.parse(line)),
  );

  const fail = error => {
    for (const { reject } of waiting.splice(0)) reject(error);
  };

  child.on('error', fail);
  child.on('exit', code => fail(new Error(`The native node exited: ${code}`)));

  return {
    async run(...words) {
      const answer = await new Promise((resolve, reject) => {
        waiting.push({ resolve, reject });
        child.stdin.write(`${words.join(' ')}\n`);
      });
      if (answer?.error)
        throw new Error(`${words[0].slice(0, 20)}: ${answer.error}`);

      return answer;
    },
    async close() {
      const gone = new Promise(resolve => child.once('exit', resolve));
      child.stdin.end();
      await Promise.race([gone, new Promise(r => setTimeout(r, 10_000))]);
      child.kill();
      rmSync(folder, { recursive: true, force: true });
    },
  };
}

const roomOf = drive =>
  createHash('sha256').update(`atomic-browser-drive-v1:${drive}`).digest('hex');

const vite = await createServer({
  configFile: false,
  appType: 'custom',
  root,
  cacheDir: join(root, 'browser/node_modules/.vite/peer-acceptance'),
  // The helpers of the web app use the same copy of these as the harness.
  resolve: {
    alias: {
      '@tomic/lib': join(root, 'browser/lib/src/index.ts'),
      '@tomic/react': join(root, 'browser/react/src/index.ts'),
    },
  },
  optimizeDeps: { entries: ['browser/e2e/scripts/peer-sync-harness.ts'] },
  server: { host: 'localhost', port: 6772, strictPort: true, watch: null },
});
vite.middlewares.use((req, res, next) => {
  if (req.url !== '/') return next();
  res.setHeader('Content-Type', 'text/html');
  res.end('<!doctype html><title>Native peer sync acceptance</title>');
});
await vite.listen();
const native = startNative();
let second;
const browser = await chromium.launch({
  executablePath: process.env.ATOMIC_CHROMIUM || undefined,
});
const deadline = setTimeout(() => browser.close(), 420_000);

async function waitUntil(done) {
  for (const end = Date.now() + 45_000; !(await done()); ) {
    if (Date.now() > end) throw new Error('Not within 45 seconds');
    await new Promise(resolve => setTimeout(resolve, 200));
  }
}

const started = Date.now();
const log = text =>
  console.log(`${((Date.now() - started) / 1000).toFixed(1)}s ${text}`);

/** A link that a frame closed is only back after its retry: later than this. */
const NO_RECONNECT_MS = 2000;

/** Runs `action`, then waits for `arrived`; the time covers both. */
async function timed(label, action, arrived, limit = Infinity) {
  const from = performance.now();
  const result = await action();
  await arrived(result);
  const ms = Math.round(performance.now() - from);
  if (ms > limit) throw new Error(`${label}: took ${ms} ms`);
  log(`PASS ${label} (${ms} ms)`);

  return result;
}

try {
  const offers = { native: 0, browser: 0 };
  const errors = [];

  const open = async (label, secret) => {
    // Each its own profile, so its own OPFS and browser id.
    const page = await (await browser.newContext()).newPage();
    const ended = [];
    page.on('pageerror', error => {
      if (!error.message.includes('ws://127.0.0.1:1'))
        errors.push(`${label}: ${error.message}`);
    });
    page.on('websocket', socket => {
      if (!socket.url().includes('/webrtc-signal')) return;

      const count = who => frame => {
        if (String(frame.payload).includes('"type":"offer"')) offers[who]++;
      };

      socket.on('framesent', count('browser'));
      socket.on('framereceived', count('native'));
    });
    page.on('console', msg => {
      const [, status] = msg.text().match(/^PEER_STATUS (.*)/s) ?? [];
      if (status === undefined) return;
      log(`${label}: ${status}`);
      // Anything else is why a link ended.
      if (!/^(Waiting|Connect)/.test(status)) ended.push(status);
    });
    await page.goto('http://localhost:6772/');
    await page.evaluate(async secret => {
      window.harness =
        await import('/browser/e2e/scripts/peer-sync-harness.ts');
      window.state = await window.harness.openPeer(secret);
      window.links = [];
    }, secret);

    return {
      page,
      ended,
      agent: await page.evaluate(() => window.state.agent.subject),
      secret: await page.evaluate(() => window.state.secret),
      // `unhosted: false` is how the app leaves a drive that just arrived: it
      // does not know yet whether a server has it.
      connect: (
        drive,
        expectedPeer,
        invitation,
        unhosted = true,
        asksToEdit = false,
      ) =>
        page.evaluate(
          ({ unhosted, ...options }) => {
            const { store } = window.state;
            if (unhosted) store.registerUnhostedDrive(options.drive);
            store.setDrive(options.drive);
            window.peerStatus = '';
            const link = new window.harness.BrowserPeerSync(store, {
              ...options,
              iceServers: [],
              onStatus: status => {
                window.peerStatus = status;
                console.log('PEER_STATUS', status);
              },
            });
            window.links.push(link);
          },
          {
            unhosted,
            drive,
            expectedPeer,
            invitation,
            asksToEdit,
            room: roomOf(drive),
            signalingUrl,
          },
        ),
      disconnect: () =>
        page.evaluate(() =>
          Promise.all(window.links.splice(0).map(link => link.close())),
        ),
      stored: subject =>
        page.evaluate(
          async subject =>
            !!(await window.state.db.getResourceWithSnapshot(subject)).snapshot,
          subject,
        ),
      connected: () =>
        page.waitForFunction(
          () => window.peerStatus?.startsWith('Connected to 1 device'),
          undefined,
          { timeout: 45_000, polling: 5 },
        ),
      has: (subject, property, value) =>
        page.waitForFunction(
          ([subject, property, value]) =>
            window.state.store.resources.get(subject)?.get(property) === value,
          [subject, property, value],
          { timeout: 45_000, polling: 5 },
        ),
      gone: subject =>
        page.waitForFunction(
          subject => !window.state.store.resources.has(subject),
          subject,
          { timeout: 45_000, polling: 5 },
        ),
      folder: (drive, name) =>
        page.evaluate(
          async ([drive, name]) => {
            const resource = await window.state.store.newResource({
              isA: 'https://atomicdata.dev/classes/Folder',
              parent: drive,
              propVals: { 'https://atomicdata.dev/properties/name': name },
            });
            await resource.save();

            return resource.subject;
          },
          [drive, name],
        ),
      set: (subject, property, value) =>
        page.evaluate(
          async ([subject, property, value]) => {
            const resource = await window.state.store.getResource(subject);
            await resource.set(property, value, false);
            await resource.save();
          },
          [subject, property, value],
        ),
    };
  };

  const nativeAgent = await native.run('agent');
  const b = await open('browser');
  const drive = await native.run('drive', 'Native');
  await native.run('share', drive, b.agent);
  await native.run('start');

  await timed(
    'the drive of the native node arrives in the browser',
    () => b.connect(drive, nativeAgent),
    () => b.has(drive, NAME, 'Native'),
  );
  await b.connected();
  const status = async () => (await native.run('status'))[drive];
  // The path is read from the statistics a moment after connecting.
  await new Promise(resolve => setTimeout(resolve, 2500));
  const { connected, relayed } = await status();
  if (connected !== 1) throw new Error(`Native counts ${connected} peers`);
  log(`native status: 1 connected, ${relayed ? 'relayed' : 'direct'}`);

  const folder = await timed(
    'live: a folder made natively shows in the browser',
    () => native.run('folder', drive, 'Shared'),
    folder => b.has(folder, NAME, 'Shared'),
  );
  await timed(
    'live: an edit in the browser reaches the native node',
    () => b.set(folder, NAME, 'Browser'),
    () => native.run('wait', folder, NAME, 'Browser'),
    NO_RECONNECT_MS,
  );
  await timed(
    'live: an edit on the native node reaches the browser',
    () => native.run('set', folder, NAME, 'Native again'),
    () => b.has(folder, NAME, 'Native again'),
  );
  await timed(
    'live: a folder made in the browser reaches the native node',
    () => b.folder(drive, 'Made-in-browser'),
    made => native.run('wait', made, NAME, 'Made-in-browser'),
  );
  await timed(
    'edits at the same moment converge',
    () =>
      Promise.all([
        native.run('set', folder, NAME, 'Both N'),
        b.set(folder, DESCRIPTION, 'Both B'),
      ]),
    async () => {
      await native.run('wait', folder, DESCRIPTION, 'Both B');
      await b.has(folder, NAME, 'Both N');
    },
  );

  await timed(
    `a file of ${FILE_BYTES} bytes reaches the browser`,
    () => native.run('file', drive, FILE_BYTES),
    ({ hash }) =>
      b.page.waitForFunction(
        async ([hash, size]) => {
          const key = Uint8Array.from(
            hash.match(/../g).map(byte => parseInt(byte, 16)),
          );
          const bytes = await window.state.db.getBlob(key);

          return bytes?.length === size;
        },
        [hash, FILE_BYTES],
        { timeout: 45_000, polling: 50 },
      ),
  );
  await timed(
    `a file of ${FILE_BYTES} bytes reaches the native node`,
    () =>
      b.page.evaluate(
        async ([drive, size]) => {
          const bytes = Uint8Array.from({ length: size }, (_, i) => i % 249);
          const [subject] = await window.state.store.uploadFiles(
            [new File([bytes], 'browser.bin')],
            drive,
          );
          const file = await window.state.store.getResource(subject);

          return file
            .get('https://atomicdata.dev/properties/blob')
            .split(':')
            .pop();
        },
        [drive, FILE_BYTES],
      ),
    hash => native.run('wait-blob', hash),
  );

  for (const who of ['browser', 'native']) {
    if (who === 'browser') await b.disconnect();
    else await native.run('stop');
    await native.run('set', folder, NAME, `Apart-${who}-N`);
    await b.set(folder, DESCRIPTION, `Apart-${who}-B`);
    await timed(
      `after the ${who} was away, both sides have both edits`,
      () =>
        who === 'browser' ? b.connect(drive, nativeAgent) : native.run('start'),
      async () => {
        await native.run('wait', folder, DESCRIPTION, `Apart-${who}-B`);
        await b.has(folder, NAME, `Apart-${who}-N`);
      },
    );
  }

  for (let i = 0; !(offers.native && offers.browser); i++) {
    if (i === MAX_RECONNECTS) throw new Error('One side never made the offer');
    await b.disconnect();
    await native.run('stop');
    // A new browser id; with the old one the order may never change.
    await b.page.evaluate(() => localStorage.clear());
    await native.run('start');
    await b.connect(drive, nativeAgent);
    await b.connected();
  }

  await b.connected();
  await timed(
    'live edits still cross after the reconnects',
    () => b.set(folder, NAME, 'Last'),
    () => native.run('wait', folder, NAME, 'Last'),
  );
  log(`offers made: ${offers.native} native, ${offers.browser} browser`);

  const doomed = await native.run('folder', drive, 'Doomed');
  await b.has(doomed, NAME, 'Doomed');
  await timed(
    'a deletion in the browser reaches the native node',
    () =>
      b.page.evaluate(
        async subject =>
          (await window.state.store.getResource(subject)).destroy(),
        doomed,
      ),
    () => native.run('wait-gone', doomed),
  );
  await timed(
    'a deletion on the native node reaches the browser',
    () => native.run('delete', folder),
    () => b.gone(folder),
  );

  const own = (
    await b.page.evaluate(() => window.harness.createDrive(window.state.store))
  ).replace(/^did:ad:/, 'atomic:');
  await b.page.evaluate(
    async ([drive, agents]) => {
      const resource = window.state.store.resources.get(drive);
      for (const right of ['read', 'write'])
        await resource.set(
          `https://atomicdata.dev/properties/${right}`,
          agents,
          false,
        );
      await resource.save();
    },
    [own, [b.agent, nativeAgent]],
  );
  await b.disconnect();
  await timed(
    'a drive of the browser arrives on the native node',
    async () => {
      await b.connect(own, b.agent);
      await native.run('join', own, b.agent);
    },
    () => native.run('wait', own, NAME, 'Peer workspace'),
  );
  await b.disconnect();

  const stranger = await open('stranger');
  await stranger.connect(drive, nativeAgent);
  let refused;

  for (const end = Date.now() + 30_000; !refused && Date.now() < end; ) {
    await new Promise(resolve => setTimeout(resolve, 200));
    const { last_error } = await status();
    // Still there from the browser that left before.
    if (!last_error?.startsWith('Peer disconnected')) refused = last_error;
  }

  // Long enough for a second try.
  await new Promise(resolve => setTimeout(resolve, 5000));
  const leaked = await stranger.page.evaluate(
    async drive =>
      window.peerStatus.startsWith('Connected') ||
      !!(await window.state.db.getResourceWithSnapshot(drive)).snapshot,
    drive,
  );
  if (!refused || leaked || (await status()).connected)
    throw new Error('A stranger was let in');
  log(`PASS a stranger gets nothing (native: ${refused})`);

  await stranger.disconnect();

  // An invite made on the native node, with nobody else online. The guest has
  // an account and a private drive of their own.
  const guest = await open('guest');
  const guestHome = await guest.page.evaluate(async () => {
    const home = await window.state.store.ensurePrivateDrive('Guest home', {
      unhosted: true,
    });

    return home.subject.replace(/^did:ad:/, 'atomic:');
  });
  const invited = await native.run('drive', 'Invited');
  const inside = await native.run('folder', invited, 'Inside');
  const invitation = await native.run('invite', invited);
  await timed(
    'an invited browser gets the drive from the native node alone',
    () => guest.connect(invited, nativeAgent, invitation),
    async () => {
      await guest.has(invited, NAME, 'Invited');
      await guest.has(inside, NAME, 'Inside');
    },
  );
  if (guest.ended.length)
    throw new Error(`The invited link ended: ${guest.ended}`);
  await timed(
    'live: an edit of the guest reaches the native node',
    () => guest.set(inside, NAME, 'Guest'),
    () => native.run('wait', inside, NAME, 'Guest'),
    NO_RECONNECT_MS,
  );
  // Its own list has the private drive too.
  const guestLists = () =>
    guest.page.evaluate(
      ([home, drives]) =>
        (window.state.store.resources.get(home).get(drives) ?? [])
          .map(id => id.replace(/^did:ad:/, 'atomic:'))
          .filter(id => id !== home),
      [guestHome, DRIVES],
    );
  await guest.page.evaluate(
    async link => {
      const { harness, state } = window;
      harness.savePeerLink(state.store, link);
      await harness.listJoinedDrives(state.store);
      await harness.listJoinedDrives(state.store, { atOnce: true });
    },
    {
      drive: invited,
      room: roomOf(invited),
      signalingUrl,
      expectedPeer: nativeAgent,
      invitation,
    },
  );
  if ((await guestLists()).join() !== invited)
    throw new Error(`The guest lists ${await guestLists()}`);
  log('PASS the invited drive is on the list of the guest, once');

  // The guest signs in on a new device, which is told nothing but the key.
  await guest.connect(guestHome, guest.agent);
  const guestSecond = startNative();
  await guestSecond.run('sign-in', guest.secret);

  try {
    await timed(
      'a new device of the guest gets the shared drive by itself',
      () => guestSecond.run('start'),
      async () => {
        await guestSecond.run('wait', guestHome, NAME, 'Guest home');
        await guestSecond.run('wait', inside, NAME, 'Guest');
      },
    );
  } finally {
    await guestSecond.close();
  }

  await guest.disconnect();

  // The guest may only read this one, until they open an invite to edit it.
  const shown = await native.run('drive', 'Shown');
  const shownItem = await native.run('folder', shown, 'Item');
  await native.run('share-read', shown, guest.agent);
  await guest.connect(shown, nativeAgent);
  await guest.has(shownItem, NAME, 'Item');
  const mayEdit = () =>
    guest.page.evaluate(async drive => {
      const { store, agent } = window.state;
      const here = await store.getResource(drive);

      return (await here.canWrite(agent.subject))[0];
    }, shown);
  if (await mayEdit()) throw new Error('A reader may edit the drive');
  await guest.disconnect();
  await timed(
    'a reader who opens an invite to edit may edit the drive',
    async () =>
      guest.connect(
        shown,
        nativeAgent,
        await native.run('invite', shown),
        true,
        true,
      ),
    async () => {
      while (!(await mayEdit())) await new Promise(r => setTimeout(r, 50));
    },
  );
  await timed(
    'live: their edit reaches the native node',
    () => guest.set(shownItem, NAME, 'Edited'),
    () => native.run('wait', shownItem, NAME, 'Edited'),
  );
  await guest.disconnect();

  // The person signs in on a new device: it knows the private drive's id from
  // the key, and has nothing.
  const home = await native.run('home');
  await native.run('list', drive);
  await native.run('set', nativeAgent, NAME, 'Pelican');
  const own2 = await native.run('folder', drive, 'Before');
  await native.run('stop');
  const fresh = await open('new browser', await native.run('secret'));
  if (fresh.agent !== nativeAgent) throw new Error('Not the same agent');
  await stranger.connect(home, nativeAgent);
  await fresh.connect(home, nativeAgent);
  await waitUntil(() => fresh.ended.some(s => s.includes('Unexpected peer')));
  if (await fresh.stored(home)) throw new Error('Took a drive of a stranger');
  log('PASS a new browser refuses a stranger in its room');
  await timed(
    'first copy: the private drive arrives on a new browser',
    () => native.run('start'),
    () => fresh.has(home, NAME, 'My drive'),
  );
  await timed(
    'the name of the person comes along with the first copy',
    () => undefined,
    () => fresh.has(nativeAgent, NAME, 'Pelican'),
  );
  await timed(
    'a name changed on the new browser reaches the native node',
    () => fresh.set(nativeAgent, NAME, 'Heron'),
    () => native.run('wait', nativeAgent, NAME, 'Heron'),
  );
  if (
    (await stranger.page.evaluate(
      ([agent, name]) => window.state.store.resources.get(agent)?.get(name),
      [nativeAgent, NAME],
    )) !== undefined
  )
    throw new Error('A stranger got the name');
  const listed = await fresh.page.evaluate(
    ([home, drives]) => window.state.store.resources.get(home).get(drives),
    [home, DRIVES],
  );
  if (listed?.join() !== drive) throw new Error(`Lists ${listed}`);
  await timed(
    'first copy: a drive it lists arrives on the new browser',
    () => fresh.connect(drive, nativeAgent, undefined, false),
    () => fresh.has(own2, NAME, 'Before'),
  );
  await timed(
    'an edit on the new browser reaches the native node, with no server known',
    () => fresh.set(own2, NAME, 'After'),
    () => native.run('wait', own2, NAME, 'After'),
  );
  if (
    await fresh.page.evaluate(
      drive => window.state.store.isUnhostedDrive(drive),
      drive,
    )
  )
    throw new Error('An arrived drive was marked unhosted');

  // Somebody shared a drive to read. It reaches the person's second device
  // from the first, and the link stays up.
  const readOnly = await native.run('drive', 'Read-only');
  const page = await native.run('folder', readOnly, 'Page');
  await native.run('share-read', readOnly, b.agent);
  await b.connect(readOnly, nativeAgent);
  await b.has(page, NAME, 'Page');
  await native.run('stop');
  const b2 = await open('second device of a reader', b.secret);
  await timed(
    'first copy: a drive that may only be read arrives on a second device',
    () => b2.connect(readOnly, b.agent),
    () => b2.has(page, NAME, 'Page'),
  );
  await b2.connected();
  // Some reconciles.
  await new Promise(resolve => setTimeout(resolve, 5000));
  if (b2.ended.length) throw new Error(`The link ended: ${b2.ended}`);
  await b.disconnect();
  await b2.disconnect();
  await b2.page.close();
  await native.run('start');
  await fresh.disconnect();
  await stranger.disconnect();

  // The other way: a browser holds the data, a native node is new.
  const person = await open('person');
  const personal = await person.page.evaluate(async drives => {
    const { store } = window.state;
    const listed = await window.harness.createDrive(store);
    const home = await store.ensurePrivateDrive('Home', { unhosted: true });
    const subject = home.subject ?? home;
    const resource = await store.getResource(subject);
    await resource.set(drives, [listed], false);
    await resource.save();

    return [subject, listed].map(id => id.replace(/^did:ad:/, 'atomic:'));
  }, DRIVES);
  const [personHome, personDrive] = personal;
  await person.set(person.agent, NAME, 'Kestrel');
  second = startNative();
  await second.run('sign-in', person.secret);
  await stranger.connect(personHome, person.agent);
  await second.run('start');
  await waitUntil(async () =>
    (await second.run('status'))[personHome]?.last_error?.includes(
      'Unexpected peer',
    ),
  );
  if (await second.run('has', personHome))
    throw new Error('Took a drive of a stranger');
  log('PASS a new native node refuses a stranger in its room');
  await timed(
    'first copy: the private drive and what it lists arrive on a new native node',
    async () => {
      for (const id of personal) await person.connect(id, person.agent);
    },
    async () => {
      await second.run('wait', personHome, NAME, 'Home');
      await second.run('wait', personDrive, NAME, 'Peer workspace');
      await second.run('wait', person.agent, NAME, 'Kestrel');
    },
  );
  const first = await second.run('folder', personDrive, 'From-new-native');
  await person.has(first, NAME, 'From-new-native');
  log('PASS a folder made on the new native node reaches the browser');
  await second.run('stop');

  const other = await open('second browser', person.secret);
  await timed(
    'first copy: the private drive arrives on a second browser',
    () => other.connect(personHome, person.agent),
    () => other.has(personHome, NAME, 'Home'),
  );
  await timed(
    'first copy: a drive it lists arrives on the second browser',
    () => other.connect(personDrive, person.agent),
    () => other.has(first, NAME, 'From-new-native'),
  );

  const { ms } = await native.run('stop');
  log(`native node stopped in ${ms} ms`);
  if (errors.length) throw new Error(errors.join('\n'));
} finally {
  clearTimeout(deadline);
  await browser.close();
  await native.close();
  await second?.close();
  await vite.close();
}
