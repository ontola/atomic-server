/** The main entry body calls this after its static imports have evaluated. */
export function markBootEntryLoaded(): void {
  try {
    sessionStorage.removeItem('atomic.bootRetryAt');
  } catch {
    // Blocked storage must not stop an otherwise successfully loaded app.
  }
}
