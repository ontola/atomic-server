import { urls } from '@tomic/react';

/**
 * Three significant digits for a nonzero number that two decimals would show as
 * zero: 0.0000375 is a real measurement and must not read as "0". Undefined for
 * any other number.
 */
export function formatTiny(value: number, locale?: string): string | undefined {
  return value !== 0 && Number(value.toFixed(2)) === 0
    ? value.toLocaleString(locale, {
        maximumSignificantDigits: 3,
        maximumFractionDigits: 20,
      })
    : undefined;
}

export function formatNumber(
  value: number | undefined,
  fractionDigits: number | undefined,
  formatting: string | undefined,
  currency?: string,
  locale = 'default',
): string {
  if (value === undefined) {
    return '';
  }

  // Bad data like negative values will cause a crash so we need to make it valid before formatting.
  const fixedFractionDigits = fixInvalidFractionDigits(fractionDigits);

  if (formatting === urls.instances.numberFormats.percentage) {
    const formatter = new Intl.NumberFormat(locale, {
      style: 'percent',
      minimumFractionDigits: fixedFractionDigits,
    });

    return formatter.format(value / 100);
  }

  if (formatting === urls.instances.numberFormats.currency) {
    try {
      const formatter = new Intl.NumberFormat(locale, {
        style: 'currency',
        currency,
        currencyDisplay: 'narrowSymbol',
        currencySign: 'accounting',
      });

      return formatter.format(value);
    } catch (e) {
      console.error(e);

      return value.toString();
    }
  }

  const formatter = new Intl.NumberFormat(locale, {
    style: 'decimal',
    minimumFractionDigits: fixedFractionDigits,
  });

  return formatter.format(value);
}

function fixInvalidFractionDigits(
  fractionDigits: number | undefined,
): number | undefined {
  if (fractionDigits === undefined) {
    return undefined;
  }

  // INTL only supports 0-20 fraction digits
  return Math.min(20, Math.max(0, fractionDigits));
}
