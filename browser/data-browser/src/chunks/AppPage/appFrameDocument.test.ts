// @wc-ignore-file
import { describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import {
  appFrameDocument,
  appFrameFile,
  cspOf,
  pluginFrameFile,
} from './appFrameDocument';

describe('appFrameDocument', () => {
  it('carries the CSP and no connect-src', () => {
    const html = appFrameDocument({ source: 'x', client: 'y', nonce: 'N1' });

    expect(html).toContain('http-equiv="Content-Security-Policy"');
    expect(html).toContain("connect-src 'none'");
    expect(html).toContain('media-src data:');
    expect(html).not.toContain('allow-same-origin');
    expect(html).not.toContain('allow-popups');
    expect(html).toContain("script-src 'nonce-N1' blob:");
    expect(html).toContain('<script type="module" nonce="N1">');
  });

  it('keeps a </script> in the source from closing the data block', () => {
    const source =
      'export const view = () => "</script><script>alert(1)</script>";';
    const html = appFrameDocument({ source, client: 'c', nonce: 'N' });
    const block = html.match(
      /<script type="application\/json" id="__atomic_sources">([\s\S]*?)<\/script>/,
    )![1];

    expect(block).not.toContain('<');
    expect(JSON.parse(block)).toEqual({ source, client: 'c' });
  });
});

// The client of a check sets the clock and chance, also for the app's top level.
it('loads the client before the app', async () => {
  const html = appFrameDocument({
    source: 'APP',
    client: 'CLIENT',
    nonce: 'N',
  });
  const [, script] = html.match(
    /<script type="module"[^>]*>([\s\S]*?)<\/script>/,
  )!;
  const loaded: string[] = [];
  const run = new Function(
    'document',
    'window',
    'URL',
    'Blob',
    'importFrom',
    `return (async () => {${script.replace('import(url)', 'importFrom(url)')}})()`,
  );

  await run(
    {
      getElementById: (id: string) =>
        id === 'root'
          ? { childElementCount: 0 }
          : {
              textContent: JSON.stringify({ source: 'APP', client: 'CLIENT' }),
            },
    },
    { __atomicModules: [], __atomicPost: () => undefined },
    { createObjectURL: ([[text]]: string[][]) => text },
    Array,
    async (text: string) => {
      // A turn later, as a real import: only what is awaited comes first.
      await undefined;
      loaded.push(text);

      return { store: {}, view: () => undefined };
    },
  );

  expect(loaded).toEqual(['CLIENT', 'APP']);
});

describe('appFrameFile', () => {
  const sha256 = (text: string) =>
    createHash('sha256').update(text).digest('base64');
  const html = appFrameFile(sha256);
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map(
    m => m[1],
  );

  it('allows its own two scripts by hash and nothing else but blob:', () => {
    const scriptSrc = html.match(/script-src ([^;]*);/)![1];

    expect(scripts).toHaveLength(2);
    expect(scriptSrc).toBe(
      `${scripts.map(s => `'sha256-${sha256(s)}'`).join(' ')} blob:`,
    );
    expect(html).toContain("connect-src 'none'");
  });

  // Outside the sandbox the sources would run as the app itself.
  it('takes no sources unless its origin is opaque', () => {
    const run = (origin: string) => {
      const listeners: string[] = [];
      const window = {
        origin,
        addEventListener: (type: string) => listeners.push(type),
      } as Record<string, unknown>;
      let failed = false;

      try {
        new Function('window', scripts[1])(window);
      } catch {
        failed = true;
      }

      return { failed, listens: listeners.length > 0 };
    };

    expect(run('https://atomic.place')).toEqual({
      failed: true,
      listens: false,
    });
    expect(run('null')).toEqual({ failed: false, listens: true });
  });
});

describe('pluginFrameFile', () => {
  const sha256 = (text: string) =>
    createHash('sha256').update(text).digest('base64');
  const html = pluginFrameFile(sha256);
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map(
    m => m[1],
  );

  it('has the CSP of an app frame, with its own script by hash', () => {
    expect(scripts).toHaveLength(1);
    expect(html).toContain(
      `content="${cspOf(`'sha256-${sha256(scripts[0])}'`)}"`,
    );
  });

  it('does nothing unless its origin is opaque', () => {
    const run = (origin: string) => {
      const window = {
        origin,
        addEventListener: vi.fn(),
        parent: { postMessage: vi.fn() },
      };

      try {
        new Function('window', scripts[0])(window);
      } catch {
        // Refused.
      }

      return [
        window.addEventListener.mock.calls.length,
        window.parent.postMessage.mock.calls.length,
      ];
    };

    expect(run('https://atomic.place')).toEqual([0, 0]);
    expect(run('null')).toEqual([1, 1]);
  });
});

describe('errors from the frame', () => {
  it('name the module instead of its random address', () => {
    const [, script] = [
      ...appFrameDocument({ source: 'x', client: 'y', nonce: 'N' }).matchAll(
        /<script (?!type="application\/json")[^>]*>([\s\S]*?)<\/script>/g,
      ),
    ].map(m => m[1]);
    const logError = console.error;
    const posted: { stack?: string }[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const frame: any = { addEventListener: () => undefined };
    new Function('window', script)(frame);
    console.error = logError;
    frame.__atomicPost = (message: { stack?: string }) => posted.push(message);
    frame.__atomicModules.push(
      ['blob:null/1', 'app'],
      ['blob:null/2', 'store'],
    );

    const error = new Error('no');
    error.stack = 'at view (blob:null/1:12:8)\nat send (blob:null/2:3:1)';
    frame.__atomicReportError(error, 'runtime');
    frame.__atomicReportError('bad syntax', 'load', 'blob:null/1:4:2');

    expect(posted.map(message => message.stack)).toEqual([
      'at view (app:12:8)\nat send (store:3:1)',
      '    at app:4:2',
    ]);
  });
});

const tauriConf = new URL(
  '../../../../../desktop/tauri.conf.json',
  import.meta.url,
);

describe('desktop CSP', () => {
  // Frames come from the app itself, so the page names no address to load one
  // from (`framesComeFromPage`).
  it.skipIf(!existsSync(tauriConf))(
    'names no remote origin in frame-src',
    () => {
      const conf = JSON.parse(readFileSync(tauriConf, 'utf8'));

      expect(conf.app.security.csp['frame-src'].split(' ').sort()).toEqual([
        "'self'",
        'blob:',
      ]);
    },
  );

  // The frame is a `srcdoc`, so it inherits the page's CSP. In the desktop app
  // that is `desktop/tauri.conf.json`, which has no nonce for the frame's two
  // inline scripts: without their hashes (and `blob:` for the imports) every
  // app on an unhosted drive is a blank pane. Fails when the shell changes;
  // update the hashes in tauri.conf.json with the ones printed here. Skipped
  // where the checkout has no `desktop/` (the CI test container only mounts
  // the browser workspace), so it guards local runs and agent sessions.
  it.skipIf(!existsSync(tauriConf))(
    "allows the frame's inline scripts and blob: imports in script-src",
    async () => {
      const conf = JSON.parse(readFileSync(tauriConf, 'utf8'));
      const scriptSrc: string = conf.app.security.csp['script-src'];
      const html = appFrameDocument({ source: 'x', client: 'y', nonce: 'N' });
      const inline = [
        ...html.matchAll(
          /<script (?!type="application\/json")[^>]*>([\s\S]*?)<\/script>/g,
        ),
      ].map(m => m[1]);

      expect(inline).toHaveLength(2);
      expect(scriptSrc).toContain('blob:');

      for (const text of inline) {
        const hash = createHash('sha256').update(text).digest('base64');

        expect(scriptSrc, `missing 'sha256-${hash}'`).toContain(
          `'sha256-${hash}'`,
        );
      }
    },
  );
});
