// @wc-ignore-file
import { core, Datatype, type Store } from '@tomic/lib';
import {
  assertPrivateWebsiteParent,
  saveWebsiteResource,
} from './websiteModel';
import { WebsiteChangedError } from './websiteSource';

export interface WebsiteField {
  subject: string;
  property: string;
  original: string | number;
}

/** What was typed is not a number that fits the column. */
export class WebsiteNumberError extends Error {}

/** Writes one field that is shown on the page to where it came from. */
export async function commitWebsiteField(
  store: Store,
  field: WebsiteField,
  value: string,
  lang = 'en',
) {
  const resource = await store.getResource(field.subject);
  const agent = store.getAgent();
  if (!agent || !(await resource.canWrite(agent.subject)))
    throw new Error('You cannot edit this content.');
  await assertPrivateWebsiteParent(store, field.subject);
  const property = await store.getResource(field.property);
  const parsed = parseWebsiteFieldValue(
    String(property.get(core.properties.datatype)),
    value,
    lang,
  );
  if ((resource.get(field.property) ?? '') !== field.original)
    throw new WebsiteChangedError();
  if (parsed === undefined) resource.remove(field.property);
  else await resource.set(field.property, parsed);
  await saveWebsiteResource(resource);
}

function separators(lang: string) {
  const parts = new Intl.NumberFormat(lang).formatToParts(12345.6);
  const of = (type: string) =>
    parts.find(part => part.type === type)?.value ?? '';

  return { decimal: of('decimal') || '.', group: of('group') };
}

/** A value as a person types it: `4,5` on a Dutch page, without `€`. */
export function websiteFieldText(value: string | number, lang = 'en'): string {
  return typeof value === 'number'
    ? String(value).replace('.', separators(lang).decimal)
    : value;
}

/** Undefined for a number that was cleared. */
export function parseWebsiteFieldValue(
  datatype: string,
  value: string,
  lang = 'en',
): string | number | undefined {
  if (datatype === Datatype.STRING) return value;
  if (datatype !== Datatype.INTEGER && datatype !== Datatype.FLOAT)
    throw new Error('Use the record editor for this field type.');
  const text = value.replace(/[\p{Sc}\s]/gu, '');
  if (!text) return undefined;

  const number = Number(plainNumber(text, lang));
  if (
    !Number.isFinite(number) ||
    (datatype === Datatype.INTEGER && !Number.isSafeInteger(number))
  )
    throw new WebsiteNumberError();

  return number;
}

/** `1.250,50` as `1250.50`; what is no number becomes `NaN`. */
function plainNumber(text: string, lang: string): string {
  const { decimal, group } = separators(lang);
  const [, sign, digits] = /^([+-]?)([\d.,'’]*\d[\d.,'’]*)$/.exec(text) ?? [];
  if (digits === undefined) return 'NaN';
  const parts = digits.split(/[.,'’]/);
  const marks = digits.replace(/\d/g, '');
  if (!marks) return sign + digits;
  const grouped = (items: string[]) =>
    /^\d{1,3}$/.test(items[0]) &&
    items.slice(1).every(item => /^\d{3}$/.test(item));
  // Only one mark: the one of the language decides, unless it can't be that.
  const last = marks.at(-1)!;
  const isDecimal = last === decimal || last !== group || !grouped(parts);
  const before = isDecimal ? parts.slice(0, -1) : parts;
  const groups = isDecimal ? marks.slice(0, -1) : marks;
  if (
    new Set(groups).size > 1 ||
    (isDecimal && groups.includes(last)) ||
    (groups && !grouped(before))
  )
    return 'NaN';

  return `${sign}${before.join('') || '0'}${isDecimal ? `.${parts.at(-1)}` : ''}`;
}
