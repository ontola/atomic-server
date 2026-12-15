// @wc-ignore-file: the words below are what people type, not UI text.
import { localDateKey } from '../tasks/myTasks';

/**
 * Reads a plain due-date phrase as typed in the chat composer after
 * `/assign @someone`: `today`, `tomorrow`, a weekday (its next occurrence,
 * never today), `20 dec`, `20 december`, `dec 20`, `20-12`, `20/12`,
 * `20-12-2027` or `2027-12-20`, in English and Dutch (`vandaag`, `morgen`,
 * `overmorgen`, `maandag`..`zondag`, `20 mrt`). A day and month without a
 * year that has passed this year means next year. The answer is the LOCAL
 * civil day as `YYYY-MM-DD` (the shape of a `date` value), or undefined.
 */
export function parseDueWords(
  phrase: string,
  today: Date = new Date(),
): string | undefined {
  const words = phrase.trim().toLowerCase().split(/\s+/).filter(Boolean);

  if (words.length === 0 || words.length > 2) return undefined;

  if (words.length === 1) {
    const [word] = words;
    const offset = RELATIVE[word];

    if (offset !== undefined) return localDateKey(addDays(today, offset));

    const weekday = WEEKDAYS[word];

    if (weekday !== undefined) {
      const ahead = (weekday - today.getDay() + 7) % 7 || 7;

      return localDateKey(addDays(today, ahead));
    }

    return numericDate(word, today);
  }

  const [a, b] = words;
  const dayFirst = /^\d{1,2}$/.test(a) ? monthOf(b) : undefined;

  if (dayFirst !== undefined) return civil(Number(a), dayFirst, today);

  const monthFirst = /^\d{1,2}$/.test(b) ? monthOf(a) : undefined;

  if (monthFirst !== undefined) return civil(Number(b), monthFirst, today);

  return undefined;
}

const RELATIVE: Record<string, number> = {
  today: 0,
  vandaag: 0,
  tomorrow: 1,
  morgen: 1,
  overmorgen: 2,
};

/** `Date.getDay()` numbers: Sunday is 0. */
const WEEKDAYS: Record<string, number> = {
  sunday: 0,
  monday: 1,
  tuesday: 2,
  wednesday: 3,
  thursday: 4,
  friday: 5,
  saturday: 6,
  zondag: 0,
  maandag: 1,
  dinsdag: 2,
  woensdag: 3,
  donderdag: 4,
  vrijdag: 5,
  zaterdag: 6,
};

/** Full month names, English and Dutch; index is the month (0 = January). */
const MONTHS: string[][] = [
  ['january', 'januari'],
  ['february', 'februari'],
  ['march', 'maart'],
  ['april'],
  ['may', 'mei'],
  ['june', 'juni'],
  ['july', 'juli'],
  ['august', 'augustus'],
  ['september'],
  ['october', 'oktober'],
  ['november'],
  ['december'],
];

/** Abbreviations that are not a prefix of a full name. */
const MONTH_ABBREVIATIONS: Record<string, number> = { mrt: 2 };

/** The month a word names: a full name, or its first three letters or more. */
function monthOf(word: string): number | undefined {
  const clean = word.replace(/\.$/, '');

  if (clean in MONTH_ABBREVIATIONS) return MONTH_ABBREVIATIONS[clean];

  if (clean.length < 3) return undefined;

  const index = MONTHS.findIndex(names =>
    names.some(name => name.startsWith(clean)),
  );

  return index === -1 ? undefined : index;
}

/** `20-12`, `20/12`, `20.12`, `20-12-2027` (day first) or `2027-12-20`. */
function numericDate(word: string, today: Date): string | undefined {
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(word);

  if (iso) {
    return civil(Number(iso[3]), Number(iso[2]) - 1, today, Number(iso[1]));
  }

  const dm = /^(\d{1,2})[-/.](\d{1,2})(?:[-/.](\d{4}))?$/.exec(word);

  if (!dm) return undefined;

  return civil(
    Number(dm[1]),
    Number(dm[2]) - 1,
    today,
    dm[3] ? Number(dm[3]) : undefined,
  );
}

/**
 * Day `day` of month `month` (0-based) as `YYYY-MM-DD`: in `year`, or else
 * the first one that is not before today. Undefined for a day the month
 * does not have.
 */
function civil(
  day: number,
  month: number,
  today: Date,
  year?: number,
): string | undefined {
  if (month < 0 || month > 11 || day < 1 || day > 31) return undefined;

  const pick = (y: number) => {
    const date = new Date(y, month, day);

    return date.getMonth() === month ? date : undefined;
  };

  if (year !== undefined) {
    const date = pick(year);

    return date && localDateKey(date);
  }

  const todayKey = localDateKey(today);

  // 29 February may be up to four years away.
  for (let y = today.getFullYear(); y <= today.getFullYear() + 4; y++) {
    const date = pick(y);

    if (date && localDateKey(date) >= todayKey) return localDateKey(date);
  }

  return undefined;
}

function addDays(date: Date, days: number): Date {
  // Calendar arithmetic, not 24-hour steps: a DST change keeps the day.
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
}
