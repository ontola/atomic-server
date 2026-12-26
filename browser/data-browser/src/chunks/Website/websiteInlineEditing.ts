// @wc-ignore-file
import { core, Datatype, type Store } from '@tomic/lib';
import {
  assertPrivateWebsiteParent,
  saveWebsiteResource,
} from './websiteModel';

export interface WebsiteField {
  subject: string;
  property: string;
  original: string | number;
}

/** Writes one field that is shown on the page to where it came from. */
export async function commitWebsiteField(
  store: Store,
  field: WebsiteField,
  value: string,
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
  );
  if ((resource.get(field.property) ?? '') !== field.original)
    throw new Error(
      'This field changed since the preview opened. Refresh the preview before editing it.',
    );
  await resource.set(field.property, parsed);
  await saveWebsiteResource(resource);

  return parsed;
}

export function parseWebsiteFieldValue(
  datatype: string,
  value: string,
): string | number {
  if (datatype === Datatype.STRING) return value;
  if (datatype !== Datatype.INTEGER && datatype !== Datatype.FLOAT)
    throw new Error('Use the record editor for this field type.');
  const text = value.trim();
  if (
    !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text) ||
    !Number.isFinite(Number(text))
  )
    throw new Error('Enter a valid number.');
  const number = Number(text);
  if (datatype === Datatype.INTEGER && !Number.isSafeInteger(number))
    throw new Error('Enter a whole number within the supported range.');

  return number;
}
