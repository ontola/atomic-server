import { getAppLocale } from '@tomic/resource-ui/helpers/appLocale';

const formatters = new Map<string, Intl.NumberFormat>();

function formatterFor(locale: string, digits: number): Intl.NumberFormat {
  const key = `${locale}/${digits}`;
  let formatter = formatters.get(key);

  if (!formatter) {
    const options = {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
      useGrouping: false,
    };

    try {
      formatter = new Intl.NumberFormat(locale, options);
    } catch {
      formatter = new Intl.NumberFormat(undefined, options);
    }

    formatters.set(key, formatter);
  }

  return formatter;
}

/**
 * A byte count as people read it, in the app's interface language: `512 B`,
 * `4.2 MB` (`4,2 MB` in Dutch), `12 GB`. A non-breaking space keeps the number
 * and its unit on one line.
 */
export function formatBytes(bytes: number): string {
  const locale = getAppLocale();

  if (bytes < 1024) return `${formatterFor(locale, 0).format(bytes)}\u00a0B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;

  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }

  const digits = value < 10 ? 1 : 0;

  return `${formatterFor(locale, digits).format(value)}\u00a0${units[unit]}`;
}
