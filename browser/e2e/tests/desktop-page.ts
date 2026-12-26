import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { nodeReachableServerUrl, SERVER_URL } from './test-utils';

type Csp = Record<string, string>;

/** The CSP of the desktop app. */
export function desktopCsp(): Csp {
  return JSON.parse(
    readFileSync(
      path.resolve(__dirname, '../../../desktop/tauri.conf.json'),
      'utf8',
    ),
  ).app.security.csp;
}

/** The files of the app; anything else is for a server, and 404 here. */
const APP_FILES =
  /^\/(?:$|app(?:\/|$)|assets\/|app_data\/|wasm\/|[\w.-]+\.(?:html|js|json|txt|xml|webmanifest)$)/;

const sha256 = (text: string) =>
  `'sha256-${createHash('sha256').update(text).digest('base64')}'`;

/**
 * Serves the built app the way Tauri does: from an origin that is no server,
 * with the desktop CSP as a header on every HTML file, plus the nonces and the
 * hashes of that file's own scripts (`set_csp` in Tauri's `manager/mod.rs`).
 * The files come from the test server, which has the build in it.
 */
export async function serveDesktopPage(
  csp: Csp,
): Promise<{ origin: string; server: Server }> {
  const files = nodeReachableServerUrl(SERVER_URL);
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://page.invalid');

    if (request.method !== 'GET' || !APP_FILES.test(url.pathname)) {
      response.writeHead(404).end();

      return;
    }

    try {
      const get = () =>
        fetch(files + url.pathname + url.search, {
          headers: { accept: request.headers.accept ?? '*/*' },
        });
      // The server closes an idle connection just as fetch reuses it.
      const file = await get().catch(get);
      const type = file.headers.get('content-type') ?? '';
      const headers: Record<string, string> = { 'content-type': type };
      const body = Buffer.from(await file.arrayBuffer());

      if (type.startsWith('text/html')) {
        const nonce = file.headers
          .get('content-security-policy')
          ?.match(/'nonce-[^']+'/)?.[0];
        const inline = [
          ...body
            .toString('utf8')
            .matchAll(/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/g),
        ].map(([, script]) => sha256(script));
        headers['content-security-policy'] = Object.entries({
          ...csp,
          'script-src': [csp['script-src'], nonce, ...inline]
            .filter(Boolean)
            .join(' '),
        })
          .map(([name, value]) => `${name} ${value}`)
          .join('; ');
      }

      response.writeHead(file.status, headers).end(body);
    } catch {
      response.writeHead(502).end();
    }
  });
  // Node closes an idle connection after 5 s, just as the browser may reuse it.
  server.keepAliveTimeout = 0;
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return { origin: `http://localhost:${port}`, server };
}
