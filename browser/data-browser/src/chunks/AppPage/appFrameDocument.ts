// @wc-ignore-file
/**
 * The document of an app's frame when the page has no server to serve it: a
 * TypeScript port of the server's shell
 * (`render_drive_plugin_ui_html_with` and `frame_csp` in
 * `server/src/handlers/plugin_ui.rs`). Keep the two in step;
 * the server's `plugin_ui.rs` tests compare their CSP directives.
 *
 * The frame is a sandboxed `srcdoc` (no `allow-same-origin`), so it is
 * null-origin and cannot touch the page. A `srcdoc` inherits the embedding
 * page's CSP, which would block the app's script, so the document carries its
 * own in a meta tag that narrows it: `connect-src 'none'` and no remote
 * images or fonts, so a view cannot send drive data anywhere. There is no
 * server to serve the sources from, so they travel inside the document and are
 * imported through blob URLs the frame makes itself (`blob:` in `script-src`
 * for that; the inline scripts need the nonce).
 */

/** The CSP directives of the frame, by name (as the meta tag has them). */
function frameCspDirectives(scriptSource: string): Record<string, string> {
  return {
    'default-src': "'none'",
    'script-src': `${scriptSource} blob:`,
    'style-src': "'unsafe-inline'",
    'img-src': 'data: blob:',
    'media-src': 'data:',
    'font-src': 'data:',
    'connect-src': "'none'",
    'base-uri': "'none'",
    'object-src': "'none'",
    'form-action': "'none'",
  };
}

export function frameCsp(nonce: string): string {
  return cspOf(`'nonce-${nonce}'`);
}

/** The same directives for any script source; the collection frame uses it too. */
export function cspOf(scriptSource: string): string {
  return Object.entries(frameCspDirectives(scriptSource))
    .map(([name, value]) => `${name} ${value}`)
    .join('; ');
}

/** A fresh nonce for one frame. */
export function newFrameNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));

  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/** JSON that is safe inside a `<script>` element: no `<` can close or open it. */
function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

/** Carries the sources itself, for a page that has nothing to load a frame from. */
export function appFrameDocument({
  source,
  client,
  nonce,
}: {
  source: string;
  client: string;
  nonce: string;
}): string {
  return shell({
    csp: frameCsp(nonce),
    scriptAttributes: ` nonce="${nonce}"`,
    data: `<script type="application/json" id="__atomic_sources">${scriptJson({ source, client })}</script>\n`,
    sources: `JSON.parse(document.getElementById('__atomic_sources').textContent)`,
    prelude: '',
  });
}

/**
 * The same frame as a file the app ships, loaded by URL, so it does not
 * inherit the page's CSP: `atomic-server` sends one that allows no `blob:` and
 * only its own nonce, which leaves a `srcdoc` app blank. The page posts the
 * sources once the frame says it is ready ({@link appFrameSources}).
 *
 * Anyone can load the file, so it only takes sources in an opaque origin:
 * without the sandbox they would run as the app itself.
 */
export function appFrameFile(hash: (script: string) => string): string {
  const parts = {
    data: '',
    scriptAttributes: '',
    sources: 'await window.__atomicFrameSources',
    prelude: `
if (window.origin !== 'null') throw new Error('An app frame needs an opaque origin.');
window.__atomicFrameSources = new Promise(function (resolve) {
  window.addEventListener('message', function (e) {
    if (e.source !== window.parent) return;
    if (e.data && e.data.type === '__atomic_app_sources') resolve(e.data);
  });
});
`,
  };
  const hashes = [
    ...shell({ ...parts, csp: '' }).matchAll(
      /<script[^>]*>([\s\S]*?)<\/script>/g,
    ),
  ].map(([, script]) => `'sha256-${hash(script)}'`);

  return shell({ ...parts, csp: cspOf(hashes.join(' ')) });
}

/**
 * The frame of a server plugin's view as a file the app ships, for a page that
 * is not of the plugin's server: a port of `render_plugin_ui_html` in
 * `server/src/handlers/plugin_ui.rs`. As there, the page posts the script and
 * the stylesheet, and the view's own SDK talks to the host over the window.
 * The script runs from a `blob:` URL, since a file has no nonce to give it.
 */
export function pluginFrameFile(hash: (script: string) => string): string {
  const script = `
// Without the sandbox the view would run as the app itself.
if (window.origin !== 'null') throw new Error('A plugin frame needs an opaque origin.');
var loaded = false;
window.addEventListener('message', function (e) {
  if (e.source !== window.parent) return;
  if (e.data && e.data.type === '__atomic_style') {
    var s = document.getElementById('__atomic_theme');
    if (s) s.textContent = e.data.css;
  }
  if (!loaded && e.data && e.data.type === '__atomic_plugin_assets' &&
      typeof e.data.js === 'string' && typeof e.data.css === 'string') {
    loaded = true;
    var style = document.createElement('style');
    style.textContent = e.data.css;
    document.head.appendChild(style);
    import(URL.createObjectURL(new Blob([e.data.js], { type: 'text/javascript' })));
  }
});
window.parent.postMessage({ type: '__atomic_plugin_ready' }, '*');
`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="${cspOf(`'sha256-${hash(script)}'`)}" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Plugin</title>
<style>html,body{margin:0;padding:0;height:100%}#root{height:100%}</style>
<style id="__atomic_theme"></style>
<script>${script}</script>
</head>
<body><div id="root"></div></body>
</html>`;
}

/** What {@link appFrameFile} waits for. */
export function appFrameSources(sources: { source: string; client: string }) {
  return { type: '__atomic_app_sources', ...sources };
}

function shell({
  csp,
  scriptAttributes,
  data,
  sources,
  prelude,
}: {
  csp: string;
  scriptAttributes: string;
  data: string;
  /** The expression the frame reads `{ source, client }` with. */
  sources: string;
  prelude: string;
}): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>App</title>
<style>html,body{margin:0;padding:0;height:100%}#root{height:100%}</style>
<style id="__atomic_theme"></style>
${data}<script type="module"${scriptAttributes}>
const root = document.getElementById('root');
try {
  const sources = ${sources};
  const load = (text, name) => {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/javascript' }));
    window.__atomicModules.push([url, name]);
    return import(url);
  };
  // First, as the client of a check sets the clock and chance that also the top
  // level of an app has to go by.
  const { store } = await load(sources.client, 'store');
  const plugin = await load(sources.source, 'app');
  if (typeof plugin.view !== 'function') {
    throw new Error('This app exports no view() function.');
  }
  await plugin.view({ root, store });
  // Says it got to the end, and how much it drew. Silence is not success: an
  // app whose view() resolves having rendered nothing is a blank panel.
  window.__atomicPost({
    type: '__atomic_plugin_rendered',
    children: root.childElementCount,
  });
} catch (e) {
  root.textContent = String(e && e.message ? e.message : e);
  window.__atomicReportError(e, 'load');
}
</script>
<script${scriptAttributes}>${prelude}
// Every error route out of the frame ends here, and goes to the host: the
// frame is null-origin, so its console belongs to nobody. This classic script
// runs before the module above (a module is deferred), so the reporter exists
// by the time a load-time throw looks for it.
//
// The host answers the ready message below with a private port, and hears
// this document on that port only: the window stays the same when a frame
// goes to another page, the port does not go along.
window.__atomicHostPort = new Promise(function (resolve) {
  window.addEventListener('message', function (e) {
    if (e.source !== window.parent) return;
    if (e.data && e.data.type === '__atomic_port' && e.ports[0]) resolve(e.ports[0]);
  });
});

window.__atomicPost = function (message) {
  window.__atomicHostPort.then(function (port) { port.postMessage(message); });
};

// The address of a module is random and says nothing: a stack has its name.
window.__atomicModules = [];
window.__atomicReportError = function (error, phase, where) {
  var message = error && error.message ? error.message : String(error);
  var stack = error && error.stack ? String(error.stack) : '';
  // A syntax error's own stack does not name the line; the event does.
  if (where && stack.indexOf(where) < 0) stack += (stack && '\\n') + '    at ' + where;
  window.__atomicModules.forEach(function (module) {
    stack = stack.split(module[0]).join(module[1]);
  });

  window.__atomicPost({
    type: '__atomic_plugin_error',
    phase: phase || 'runtime',
    message: message,
    stack: stack || undefined,
  });
};

window.addEventListener('error', function (e) {
  var where = e.filename && e.lineno ? e.filename + ':' + e.lineno + ':' + e.colno : undefined;
  window.__atomicReportError(e.error || e.message, 'runtime', where);
});

// What an app logs as an error it caught itself. The host keeps it for the
// app's author and shows nobody anything.
var consoleError = console.error;
console.error = function () {
  consoleError.apply(console, arguments);
  try {
    window.__atomicPost({
      type: '__atomic_plugin_console',
      message: Array.prototype.map.call(arguments, function (value) {
        if (value && value.message) return String(value.name || 'Error') + ': ' + value.message;
        return typeof value === 'object' ? JSON.stringify(value) : String(value);
      }).join(' ').slice(0, 1000),
    });
  } catch (e) {}
};

window.addEventListener('unhandledrejection', function (e) {
  window.__atomicReportError(e.reason, 'runtime');
});

window.addEventListener('message', function (e) {
  if (e.source !== window.parent) return;
  if (e.data && e.data.type === '__atomic_style') {
    var s = document.getElementById('__atomic_theme');
    if (s) s.textContent = e.data.css;
  }
});
if (window.parent) window.parent.postMessage({ type: '__atomic_plugin_ready', port: true }, '*');
</script>
</head>
<body><div id="root"></div></body>
</html>`;
}
