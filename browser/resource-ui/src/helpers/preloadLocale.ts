// @wc-ignore-file
import { loadAtomicLocale as loadLocale } from '../locales/runtime.js';
import { getAppLocale } from './appLocale.js';

// Start fetching the translation catalog while the rest of the app is still
// being fetched and evaluated. LocaleProvider holds the whole app back until
// the catalog is in, and used to begin loading it only from an effect after
// its own first commit: a serial hop in front of the first real render.
//
// No React imports here: this must stay the first import in index.tsx.
export { SUPPORTED_LOCALES, getBrowserLocale } from './appLocale.js';

if (typeof window !== 'undefined') {
  void loadLocale(getAppLocale()).catch(() => undefined);
}
