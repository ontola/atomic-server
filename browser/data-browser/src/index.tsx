// First, so `crypto.randomUUID` exists before any other module uses it.
import './helpers/cryptoPolyfill';
import './helpers/configureZod';
// First, so the catalog download starts before the rest of the app evaluates.
import './helpers/preloadLocale';
import { reactErrorHandler } from '@sentry/react';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { sha256, sha512 } from '@noble/hashes/sha2.js';
// Before App, whose module waits for storage: the window must be closable
// while the app starts, and when that fails.
import './helpers/mountWindowControls';
import App from './App';
import { captureSecretFragment } from './helpers/secretFragment';
import { initSentry } from './helpers/sentry';
import { setClientTelemetryAppVersion } from '@tomic/react';
import {
  forgetBootRetry,
  reloadOnStaleChunk,
} from './helpers/staleChunkReload';
import {
  afterNextPaint,
  hideBootSplashWhenSettled,
} from './helpers/bootSplash';
import { getManagedApiBase, hasManagedApi } from './helpers/managed/api';
// Side-effect import: installs a global capture-phase `wheel` listener
// before any route mounts. CanvasPage uses it to ignore momentum-scroll
// tails carried over from the previous view (see the file's doc-comment).
import './helpers/wheelSession';
// Side-effect import: queues atomic:// deep links forwarded by the Tauri
// shell so a link that launched the app isn't lost before React mounts.
import './helpers/deepLinkQueue';

/**
 * Polyfill for crypto.subtle.digest in non-secure contexts (e.g., local IPs).
 * Some dependencies like @openrouter/sdk and hashery use this, but browsers
 * disable it on anything but localhost/HTTPS.
 */
if (
  typeof window !== 'undefined' &&
  (!window.crypto || !window.crypto.subtle || !window.crypto.subtle.digest)
) {
  console.warn(
    'Atomic Server: Providing a polyfill for crypto.subtle.digest in an insecure context.',
  );

  // Ensure the object hierarchy exists
  if (!window.crypto) {
    // @ts-ignore
    window.crypto = {};
  }

  if (!window.crypto.subtle) {
    // @ts-ignore
    window.crypto.subtle = {};
  }

  // Only patch if missing (though the outer IF already checks this)
  if (!window.crypto.subtle.digest) {
    window.crypto.subtle.digest = async (algorithm, data) => {
      const algoStr =
        typeof algorithm === 'string'
          ? algorithm.toUpperCase()
          : // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (algorithm as unknown as { name: string }).name.toUpperCase();

      const input =
        data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer);

      if (algoStr === 'SHA-256' || algoStr === 'SHA256') {
        return sha256(input).buffer as ArrayBuffer;
      }

      if (algoStr === 'SHA-512' || algoStr === 'SHA512') {
        return sha512(input).buffer as ArrayBuffer;
      }

      throw new Error(
        `Polyfill: Unsupported hash algorithm: ${algoStr}. Only SHA-256 and SHA-512 are supported in this context.`,
      );
    };
  }
}

// A handed-over `#secret=` leaves the URL before anything records URLs.
captureSecretFragment();
// Before the first render, so errors thrown while mounting are reported too.
initSentry();
// Sent with the browser's timings, to a server that asks for them.
setClientTelemetryAppVersion(__APP_VERSION__);
forgetBootRetry();
reloadOnStaleChunk();

const root = createRoot(document.getElementById('root')!, {
  onCaughtError: reactErrorHandler(),
  onUncaughtError: reactErrorHandler(),
  onRecoverableError: reactErrorHandler(),
});
root.render(
  <StrictMode>
    <App />
  </StrictMode>,
);

// The splash stays up until no loader of the app's own is showing, so the one
// splash covers the whole wait instead of handing over to pane spinners of
// another size and position.
void afterNextPaint().then(() => hideBootSplashWhenSettled());

// The account server is another origin, and the first session check against
// it paid for DNS, TLS and CORS on the spot: 1.2 s on a first visit. Open the
// connection now, while the app is still starting.
if (hasManagedApi()) {
  try {
    const link = document.createElement('link');
    link.rel = 'preconnect';
    link.href = new URL(getManagedApiBase(), window.location.href).origin;
    link.crossOrigin = 'use-credentials';
    document.head.appendChild(link);
  } catch {
    // An unparsable base is reported where it is used.
  }
}
