/** Only the server's query endpoint is a generated collection. */
export function queryUrl(subject: string): URL | undefined {
  if (!subject.includes('/query') || !URL.canParse(subject)) return;

  const url = new URL(subject);

  return url.pathname === '/query' ? url : undefined;
}
