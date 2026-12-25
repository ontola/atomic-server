import {
  Datatype,
  type JSONValue,
  type Resource,
  canonicalIdentifier,
} from '@tomic/lib';

/**
 * A property value with its datatype, as it crosses to Dart: `[type, value]`.
 * The types are the ones of `Value` in packages/atomic_sync; timestamps are
 * milliseconds, json is JSON text, an array holds values of type `link` and
 * `nested`, and `nested` holds properties.
 */
export type Typed = [type: string, value: unknown];
export type TypedProps = Record<string, Typed>;

const WRITE_AS: Record<string, Datatype | undefined> = {
  string: Datatype.STRING,
  markdown: Datatype.MARKDOWN,
  slug: Datatype.SLUG,
  date: Datatype.DATE,
  uri: Datatype.URI,
  link: Datatype.ATOMIC_URL,
  integer: Datatype.INTEGER,
  float: Datatype.FLOAT,
  timestamp: Datatype.TIMESTAMP,
  boolean: Datatype.BOOLEAN,
  array: Datatype.RESOURCEARRAY,
  json: Datatype.JSON,
  localized: Datatype.LOCALIZEDTEXT,
};

/** A typed value as `@tomic/lib` stores it, with the datatype to tag it by. */
export function fromTyped([type, value]: Typed): {
  value: JSONValue;
  datatype: Datatype | undefined;
} {
  if (type === 'nested') {
    return { value: nestedJson(value as TypedProps), datatype: undefined };
  }

  const datatype = WRITE_AS[type];
  if (!datatype) throw new Error(`Cannot write a value of type ${type}`);

  if (type === 'json') {
    return { value: JSON.parse(value as string) as JSONValue, datatype };
  }

  if (type === 'array') {
    return {
      value: (value as Typed[]).map(item => fromTyped(item).value),
      datatype,
    };
  }

  return { value: value as JSONValue, datatype };
}

function nestedJson(props: TypedProps): JSONValue {
  return Object.fromEntries(
    Object.entries(props).map(([p, v]) => [p, fromTyped(v).value]),
  ) as JSONValue;
}

const isLink = (s: string) =>
  /^(atomic:|did:ad:|https?:\/\/|internal:)/.test(s);

/**
 * `value` with its type: from the `datatypes` tag its writer left, else what
 * the server makes of an untagged value (`loro_value_to_atomic_value` in
 * lib/src/loro.rs).
 */
export function toTyped(value: JSONValue, tag?: string): Typed | undefined {
  if (value === undefined || value === null) return undefined;

  switch (tag) {
    case 'json':
      return ['json', JSON.stringify(value)];
    case 'localizedText':
      if (typeof value === 'object') return ['localized', value];
      break;
    case 'atomicUrl':
      if (typeof value === 'string')
        return ['link', canonicalIdentifier(value)];
      break;
    case 'resourceArray':
      if (Array.isArray(value)) return array(value);
      break;
    case 'timestamp':
      if (typeof value === 'number') return ['timestamp', value];
      break;
    case 'string':
    case 'markdown':
    case 'slug':
    case 'uri':
    case 'date':
      if (typeof value === 'string') return [tag, value];
      break;
  }

  if (typeof value === 'string') {
    return isLink(value)
      ? ['link', canonicalIdentifier(value)]
      : ['string', value];
  }

  if (typeof value === 'number') {
    return [Number.isInteger(value) ? 'integer' : 'float', value];
  }

  if (typeof value === 'boolean') return ['boolean', value];

  if (Array.isArray(value)) {
    return value.every(v => typeof v === 'string')
      ? array(value)
      : ['json', JSON.stringify(value)];
  }

  return ['nested', typedProps(value as Record<string, JSONValue>)];
}

function array(items: JSONValue[]): Typed {
  return [
    'array',
    items.flatMap((item): Typed[] => {
      if (typeof item === 'string')
        return [['link', canonicalIdentifier(item)]];
      const typed = toTyped(item);

      return typed ? [typed] : [];
    }),
  ];
}

function typedProps(
  props: Record<string, JSONValue>,
  tags: Record<string, string> = {},
): TypedProps {
  const out: TypedProps = {};

  for (const [property, value] of Object.entries(props)) {
    const typed = toTyped(value, tags[property]);
    if (typed) out[property] = typed;
  }

  return out;
}

const CREATED_AT = 'https://atomicdata.dev/properties/createdAt';

/** Every property of `resource`, typed. */
export function resourceProps(resource: Resource): TypedProps {
  const tags = (resource.getLoroDoc()?.getMap('datatypes').toJSON() ??
    {}) as Record<string, string>;

  const props = typedProps(
    Object.fromEntries(
      resource.getEntries().filter(([, v]) => !(v instanceof Uint8Array)) as [
        string,
        JSONValue,
      ][],
    ),
    tags,
  );
  // Not in the document itself: the server derives it from the certificate.
  const created = resource.getCreatedAt();
  if (created) props[CREATED_AT] = ['timestamp', created];

  return props;
}
