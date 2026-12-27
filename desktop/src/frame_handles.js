// Runs in every frame, before anything else there. Only the page itself talks
// to the shell, so a frame (an app, a view) gets no handles of it.
if (window !== window.top) {
  const take = (owner, name) => {
    try {
      if (owner)
        Object.defineProperty(owner, name, {
          value: undefined,
          writable: false,
          configurable: false,
        });
    } catch {
      // Go on with the next one.
    }
  };
  // macOS, iOS and Linux. `window.webkit` itself cannot be replaced, and what
  // it has comes from its prototype.
  take(window.webkit && Object.getPrototypeOf(window.webkit), 'messageHandlers');
  // Windows.
  take(window.chrome, 'webview');
}
