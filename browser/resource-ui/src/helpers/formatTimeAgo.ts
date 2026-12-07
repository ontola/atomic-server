import { getAppLocale } from './appLocale.js';

const formatters = new Map<string, Intl.RelativeTimeFormat>();

/** In the app's interface language, not the browser's: a Dutch UI says "2 uur geleden". */
function formatterFor(locale: string): Intl.RelativeTimeFormat {
  let formatter = formatters.get(locale);

  if (!formatter) {
    try {
      formatter = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
    } catch {
      formatter = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
    }

    formatters.set(locale, formatter);
  }

  return formatter;
}

const DIVISIONS: {
  amount: number;
  name: Intl.RelativeTimeFormatUnit;
}[] = [
  { amount: 60, name: 'seconds' },
  { amount: 60, name: 'minutes' },
  { amount: 24, name: 'hours' },
  { amount: 7, name: 'days' },
  { amount: 4.34524, name: 'weeks' },
  { amount: 12, name: 'months' },
  { amount: Number.POSITIVE_INFINITY, name: 'years' },
];

// https://blog.webdevsimplified.com/2020-07/relative-time-format/
export function formatTimeAgo(date: Date): string | undefined {
  const formatter = formatterFor(getAppLocale());
  let duration = (date.getTime() - new Date().getTime()) / 1000;

  for (let i = 0; i <= DIVISIONS.length; i++) {
    const division = DIVISIONS[i];

    if (Math.abs(duration) < division.amount) {
      return formatter.format(Math.round(duration), division.name);
    }

    duration /= division.amount;
  }
}
