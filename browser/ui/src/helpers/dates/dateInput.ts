import { isCalendarDate } from './isCalendarDate.js';
import { localCalendarDate } from './calendarDate.js';

type Field = 'day' | 'month' | 'year';

// A day and month that differ in every locale, so their order is unambiguous.
const PROBE = new Date(2000, 10, 22);

const numericFormatter = (locale?: string) =>
  new Intl.DateTimeFormat(locale, {
    calendar: 'gregory',
    day: 'numeric',
    month: 'numeric',
    year: 'numeric',
    numberingSystem: 'latn',
  });

/** The order the locale writes a numeric date in, e.g. day-month-year. */
export function dateFieldOrder(locale?: string): Field[] {
  return numericFormatter(locale)
    .formatToParts(PROBE)
    .map(part => part.type)
    .filter((type): type is Field =>
      ['day', 'month', 'year'].includes(type as string),
    );
}

const PLACEHOLDER: Record<Field, string> = {
  day: 'dd',
  month: 'mm',
  year: 'yyyy',
};

/** The locale's numeric date pattern, e.g. `dd/mm/yyyy`, as a hint. */
export function dateInputPlaceholder(locale?: string): string {
  return numericFormatter(locale)
    .formatToParts(PROBE)
    .map(part =>
      part.type === 'literal'
        ? part.value
        : (PLACEHOLDER[part.type as Field] ?? ''),
    )
    .join('');
}

/**
 * Reads a typed date as a civil date (`YYYY-MM-DD`), or undefined when it
 * isn't one. Days and months need no leading zero. Accepts year-first
 * (`2026-10-2`) and the locale's own numeric order (`2/10/2026` in en-GB,
 * `10/2/2026` in en-US), with `-`, `/`, `.` or spaces between the parts. The
 * year must have four digits, so `2/10/26` is not guessed at.
 */
export function parseDateInput(
  text: string,
  locale?: string,
): string | undefined {
  // Some locales wrap date separators in directional marks.
  const trimmed = text.replace(/[\u200e\u200f\u061c]/g, '').trim();

  // Eight bare digits, as typed into the old native date input: the locale's
  // order with a two-digit day and month (`02102026`), else year first.
  if (/^\d{8}$/.test(trimmed)) {
    const order = dateFieldOrder(locale);
    const widths: Record<Field, number> = { day: 2, month: 2, year: 4 };
    let at = 0;
    const split = order.map(field => {
      const part = trimmed.slice(at, at + widths[field]);
      at += widths[field];

      return part;
    });

    return (
      (order.length === 3
        ? parseDateInput(split.join('-'), locale)
        : undefined) ??
      parseDateInput(
        `${trimmed.slice(0, 4)}-${trimmed.slice(4, 6)}-${trimmed.slice(6)}`,
      )
    );
  }

  const parts = trimmed.split(/[\s./-]+/).filter(Boolean);

  if (parts.length !== 3 || !parts.every(part => /^\d+$/.test(part))) {
    return undefined;
  }

  let order: Field[];

  if (parts[0].length === 4) {
    order = ['year', 'month', 'day'];
  } else {
    order = dateFieldOrder(locale);

    // A locale that writes the year in the middle, or not at all.
    if (order.length !== 3) {
      return undefined;
    }
  }

  const fields = Object.fromEntries(
    order.map((field, i) => [field, parts[i]]),
  ) as Record<Field, string>;

  if (
    fields.year.length !== 4 ||
    fields.month.length > 2 ||
    fields.day.length > 2
  ) {
    return undefined;
  }

  const date = `${fields.year}-${fields.month.padStart(2, '0')}-${fields.day.padStart(2, '0')}`;

  return isCalendarDate(date) ? date : undefined;
}

/** A civil date as the locale writes it numerically, for editing. */
export function formatDateInput(value: unknown, locale?: string): string {
  if (!isCalendarDate(value)) {
    return typeof value === 'string' ? value : '';
  }

  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  date.setFullYear(year);

  return numericFormatter(locale)
    .formatToParts(date)
    .map(part =>
      part.type === 'year' ? part.value.padStart(4, '0') : part.value,
    )
    .join('');
}

function clockText(minutes: number) {
  const hour = String(Math.floor(minutes / 60)).padStart(2, '0');

  return hour + ':' + String(minutes % 60).padStart(2, '0');
}

function clockMinutes(text: string) {
  const parts = /^(\d{1,2}):?(\d{2})$/.exec(text);
  if (!parts || Number(parts[1]) > 23 || Number(parts[2]) > 59) return;

  return Number(parts[1]) * 60 + Number(parts[2]);
}

export function stepClock(text: string, delta: number): string {
  const minutes = clockMinutes(text);
  if (minutes === undefined) return text;
  const day = 24 * 60;

  return clockText((minutes + delta + day) % day);
}

/** Minute precision in the user's local zone, including for midnight and epoch zero. */
export function formatDateTimeInput(value: unknown, locale?: string): string {
  if (typeof value !== 'number') return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const day = formatDateInput(localCalendarDate(date), locale);

  return day + ' ' + clockText(date.getHours() * 60 + date.getMinutes());
}

/** Accept a typed local date plus time or a pasted datetime-local value. */
export function parseDateTimeInput(
  text: string,
  locale?: string,
): number | undefined {
  const match = /^(.+?)[T\s]+(\d{1,2}:?\d{2})$/.exec(text.trim());
  if (!match) return undefined;
  const day = parseDateInput(match[1], locale);
  const minutes = clockMinutes(match[2]);
  if (!day || minutes === undefined) return undefined;
  const instant = new Date(day + 'T' + clockText(minutes));

  // Date silently advances times in a spring-forward gap. Never store that
  // adjusted hour in place of the one the user entered.
  if (
    instant.getHours() * 60 + instant.getMinutes() !== minutes ||
    localCalendarDate(instant) !== day
  )
    return undefined;

  return instant.getTime();
}
