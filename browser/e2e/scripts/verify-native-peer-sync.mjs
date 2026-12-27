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
import { networkInterfaces, tmpdir } from 'node:os';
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

/**
 * Without any IPv6 on the machine Chromium never finishes gathering (its IPv6
 * socket fails to open and that port is never counted as done), and
 * `WebRtcPeer` waits for the end. Report it a second after the first candidate.
 */
function endGathering() {
  const { prototype } = RTCPeerConnection;
  const { get } = Object.getOwnPropertyDescriptor(
    prototype,
    'iceGatheringState',
  );
  const done = new WeakSet();
  Object.defineProperty(prototype, 'iceGatheringState', {
    get() {
      return done.has(this) ? 'complete' : get.call(this);
    },
  });
  const Original = RTCPeerConnection;
  window.RTCPeerConnection = class extends Original {
    constructor(...args) {
      super(...args);
      this.addEventListener(
        'icecandidate',
        () =>
          setTimeout(() => {
            if (get.call(this) === 'complete') return;
            done.add(this);
            this.dispatchEvent(new Event('icegatheringstatechange'));
          }, 1000),
        { once: true },
      );
    }
  };
}

const hasIpv6 = Object.values(networkInterfaces())
  .flat()
  .some(address => address.family === 'IPv6');

const roomOf = drive =>
  createHash('sha256').update(`atomic-browser-drive-v1:${drive}`).digest('hex');

const vite = await createServer({
  configFile: false,
  root,
  cacheDir: join(root, 'browser/node_modules/.vite/peer-acceptance'),
  optimizeDeps: { entries: ['browser/e2e/scripts/peer-sync-harness.ts'] },
  server: { host: 'localhost', port: 6772, strictPort: true },
});
vite.middlewares.use((req, res, next) => {
  if (req.url !== '/') return next();
  res.setHeader('Content-Type', 'text/html');
  res.end('<!doctype html><title>Native peer sync acceptance</title>');
});
await vite.listen();
const native = startNative();
const browser = await chromium.launch({
  executablePath: process.env.ATOMIC_CHROMIUM || undefined,
});
const deadline = setTimeout(() => browser.close(), 240_000);

const started = Date.now();
const log = text =>
  console.log(`${((Date.now() - started) / 1000).toFixed(1)}s ${text}`);
if (!hasIpv6) log('no IPv6 here: ending candidate gathering for Chromium');

/** Runs `action`, then waits for `arrived`; the time covers both. */
async function timed(label, action, arrived) {
  const from = performance.now();
  const result = await action();
  await arrived(result);
  log(`PASS ${label} (${Math.round(performance.now() - from)} ms)`);

  return result;
}

try {
  const offers = { native: 0, browser: 0 };
  const errors = [];

  const open = async label => {
    // Each its own profile, so its own OPFS and browser id.
    const page = await (await browser.newContext()).newPage();
    if (!hasIpv6) await page.addInitScript(endGathering);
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
      if (msg.text().startsWith('PEER_STATUS')) log(`${label}: ${msg.text()}`);
    });
    await page.goto('http://localhost:6772/');
    await page.evaluate(async () => {
      window.harness =
        await import('/browser/e2e/scripts/peer-sync-harness.ts');
      window.state = await window.harness.openPeer();
    });

    return {
      page,
      agent: await page.evaluate(() => window.state.agent.subject),
      connect: (drive, expectedPeer) =>
        page.evaluate(
          options => {
            const { store } = window.state;
            store.registerUnhostedDrive(options.drive);
            store.setDrive(options.drive);
            window.peerStatus = '';
            window.link = new window.harness.BrowserPeerSync(store, {
              ...options,
              iceServers: [],
              onStatus: status => {
                window.peerStatus = status;
                console.log('PEER_STATUS', status);
              },
            });
          },
          { drive, expectedPeer, room: roomOf(drive), signalingUrl },
        ),
      disconnect: () => page.evaluate(() => window.link.close()),
      connected: () =>
        page.waitForFunction(
          () => window.peerStatus?.startsWith('Connected to 1 browser'),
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

  const { ms } = await native.run('stop');
  log(`native node stopped in ${ms} ms`);
  if (errors.length) throw new Error(errors.join('\n'));
} finally {
  clearTimeout(deadline);
  await browser.close();
  await native.close();
  await vite.close();
}
