/** Only the server's query endpoint is a generated collection. */
export function queryUrl(subject: string): URL | undefined {
  if (!subject.includes('/query')) return;
  const url = URL.parse(subject);

  return url?.pathname === '/query' ? url : undefined;
}
