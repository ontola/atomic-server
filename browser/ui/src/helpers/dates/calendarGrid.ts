// @wc-ignore-file
/** Use local calendar arithmetic so a day step also works across DST. */
export function addDays(day: Date, count: number): Date {
  const result = new Date(day);
  result.setDate(result.getDate() + count);

  return result;
}

export function addMonths(day: Date, count: number): Date {
  const result = new Date(day);
  result.setMonth(day.getMonth() + count + 1, 0);
  result.setDate(Math.min(day.getDate(), result.getDate()));

  return result;
}

export function weekStart(locale: string): number {
  const info = new Intl.Locale(locale) as Intl.Locale & {
    getWeekInfo?: () => { firstDay: number };
    weekInfo?: { firstDay: number };
  };
  const week = info.getWeekInfo?.() ?? info.weekInfo;

  if (week) return week.firstDay % 7;

  return ['US', 'CA', 'JP', 'BR', 'ID'].includes(info.maximize().region ?? '')
    ? 0
    : 1;
}

export function weekOffset(day: Date, firstDay: number): number {
  return (day.getDay() - firstDay + 7) % 7;
}

export function monthGrid(cursor: Date, firstDay: number): Date[][] {
  const first = addDays(cursor, 1 - cursor.getDate());
  const start = addDays(first, -weekOffset(first, firstDay));

  return Array.from({ length: 6 }, (_row, week) =>
    Array.from({ length: 7 }, (_, index) => addDays(start, week * 7 + index)),
  );
}

export function moveDay(
  day: Date,
  firstDay: number,
  key: string,
  shift: boolean,
): Date | undefined {
  switch (key) {
    case 'ArrowLeft':
      return addDays(day, -1);
    case 'ArrowRight':
      return addDays(day, 1);
    case 'ArrowUp':
      return addDays(day, -7);
    case 'ArrowDown':
      return addDays(day, 7);
    case 'Home':
      return addDays(day, -weekOffset(day, firstDay));
    case 'End':
      return addDays(day, 6 - weekOffset(day, firstDay));
    case 'PageUp':
      return addMonths(day, shift ? -12 : -1);
    case 'PageDown':
      return addMonths(day, shift ? 12 : 1);
  }
}
