import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Plugin } from 'vite';

const moduleId = 'virtual:collection-frame-url';
const resolvedId = '\0' + moduleId;
const filename = 'collection-frame.html';

function frameDocument(shellPath: string): string {
  // HTML parsing normalizes line endings before the browser hashes the script.
  const shell = readFileSync(shellPath, 'utf8').replace(/\r\n?/g, '\n');
  const scriptTag = '<script nonce="__ATOMIC_FRAME_NONCE__">';
  const script = shell.split(scriptTag)[1]?.split('</script>')[0];

  if (!script) throw new Error('Missing collection frame bootstrap script');

  const hash = createHash('sha256').update(script).digest('base64');
  const csp = [
    "default-src 'none'",
    `script-src 'sha256-${hash}' blob:`,
    "style-src 'unsafe-inline'",
    'img-src data: blob:',
    'font-src data:',
    "connect-src 'none'",
    "base-uri 'none'",
    "object-src 'none'",
    "form-action 'none'",
  ].join('; ');

  return shell
    .replace(
      '<head>',
      `<head><meta http-equiv="Content-Security-Policy" content="${csp}">`,
    )
    .replace(scriptTag, '<script>');
}

/** Ship the trusted startup document with the SPA, including static hosts. */
export function collectionFramePlugin(shellPath: string): Plugin {
  let devUrl: string | undefined;

  return {
    name: 'atomic-collection-frame',
    configureServer(server) {
      devUrl = `${server.config.base}${filename}`;
      server.middlewares.use((request, response, next) => {
        if (request.url !== devUrl) return next();
        response.setHeader('Content-Type', 'text/html; charset=utf-8');
        response.end(frameDocument(shellPath));
      });
    },
    resolveId(id) {
      if (id === moduleId) return resolvedId;
    },
    load(id) {
      if (id !== resolvedId) return;
      if (devUrl) return `export default ${JSON.stringify(devUrl)};`;
      this.addWatchFile(shellPath);
      const ref = this.emitFile({
        type: 'asset',
        name: filename,
        source: frameDocument(shellPath),
      });

      return `export default import.meta.ROLLUP_FILE_URL_${ref};`;
    },
  };
}
