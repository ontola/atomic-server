/**
 * Indents a JSON response body for display. Anything that is not JSON (Turtle,
 * an error page, a truncated body) comes back unchanged.
 */
export function prettyPrintJson(body: string, contentType: string): string {
  if (!/json/i.test(contentType)) return body;

  try {
    return JSON.stringify(JSON.parse(body), null, 2);
  } catch {
    return body;
  }
}
