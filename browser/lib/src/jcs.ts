/** JSON Canonicalization Scheme (RFC 8785), for JSON that gets hashed. */
export function jcs(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    return `[${value.map(jcs).join(',')}]`;
  }

  const obj = value as Record<string, unknown>;

  return `{${Object.keys(obj)
    .sort()
    .map(key => `${JSON.stringify(key)}:${jcs(obj[key])}`)
    .join(',')}}`;
}
