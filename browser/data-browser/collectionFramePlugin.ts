import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Plugin } from 'vite';
import {
  appFrameFile,
  cspOf,
  pluginFrameFile,
} from './src/chunks/AppPage/appFrameDocument';

const sha256 = (script: string) =>
  createHash('sha256').update(script).digest('base64');

function frameDocument(shellPath: string): string {
  // HTML parsing normalizes line endings before the browser hashes the script.
  const shell = readFileSync(shellPath, 'utf8').replace(/\r\n?/g, '\n');
  const scriptTag = '<script nonce="__ATOMIC_FRAME_NONCE__">';
  const script = shell.split(scriptTag)[1]?.split('</script>')[0];

  if (!script) throw new Error('Missing collection frame bootstrap script');

  const hash = sha256(script);
  const csp = cspOf(`'sha256-${hash}'`);

  return shell
    .replace(
      '<head>',
      `<head><meta http-equiv="Content-Security-Policy" content="${csp}">`,
    )
    .replace(scriptTag, '<script>');
}

/** Ship the trusted startup document with the SPA, including static hosts. */
export function collectionFramePlugin(shellPath: string): Plugin {
  return framePlugin(
    'collection-frame',
    () => frameDocument(shellPath),
    shellPath,
  );
}

/** Ship the frame of an app whose code the page has (`AppFrame.tsx`). */
export function appFramePlugin(): Plugin {
  return framePlugin('app-frame', () => appFrameFile(sha256));
}

/** Ship the frame of a server plugin's view (`PluginView.tsx`). */
export function pluginFramePlugin(): Plugin {
  return framePlugin('plugin-frame', () => pluginFrameFile(sha256));
}

/** Serves or emits `<name>.html`; `virtual:<name>-url` is its URL. */
function framePlugin(
  name: string,
  html: () => string,
  watched?: string,
): Plugin {
  const moduleId = `virtual:${name}-url`;
  const resolvedId = '\0' + moduleId;
  const filename = `${name}.html`;
  let devUrl: string | undefined;

  return {
    name: `atomic-${name}`,
    configureServer(server) {
      devUrl = `${server.config.base}${filename}`;
      server.middlewares.use((request, response, next) => {
        if (request.url !== devUrl) return next();
        response.setHeader('Content-Type', 'text/html; charset=utf-8');
        response.end(html());
      });
    },
    resolveId(id) {
      if (id === moduleId) return resolvedId;
    },
    load(id) {
      if (id !== resolvedId) return;
      if (devUrl) return `export default ${JSON.stringify(devUrl)};`;
      if (watched) this.addWatchFile(watched);
      const ref = this.emitFile({
        type: 'asset',
        name: filename,
        source: html(),
      });

      return `export default import.meta.ROLLUP_FILE_URL_${ref};`;
    },
  };
}
