// Injected by Vite `define` (see vite.config.ts) — build/version info shown on
// the About page.
declare const __APP_VERSION__: string;
declare const __GIT_COMMIT__: string;
declare const __BUILD_TIME__: string;
/** Content hash of the atomic-wasm pair; see `helpers/wasmUrls.ts`. */
declare const __WASM_VERSION__: string;

declare module 'virtual:collection-frame-url' {
  const url: string;

  export default url;
}

declare module 'virtual:app-frame-url' {
  const url: string;

  export default url;
}

declare module 'virtual:plugin-frame-url' {
  const url: string;

  export default url;
}
