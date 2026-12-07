// @wc-ignore-file
// The app's interface language, readable without React and without loading a
// catalog, so plain helpers (dates, numbers) can follow it. `LocaleProvider`
// stores the person's choice as JSON under `atomic.locale`, and the tree
// remounts when it changes, so reading it at call time is always current.
export const SUPPORTED_LOCALES = ['en', 'es', 'fr', 'de', 'nl', 'id'];

export function getBrowserLocale(): string {
  if (typeof navigator === 'undefined') return 'en';
  const locales = navigator.languages.map(x => x.trim().split(/-|_/)[0]);

  return locales.find(x => SUPPORTED_LOCALES.includes(x)) ?? 'en';
}

/** The chosen interface language, else the browser's closest supported one. */
export function getAppLocale(): string {
  try {
    const stored = window.localStorage.getItem('atomic.locale');

    if (stored) return JSON.parse(stored) as string;
  } catch {
    // Fall through to the browser language.
  }

  return getBrowserLocale();
}
