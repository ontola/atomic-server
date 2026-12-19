import { paths } from '../routes/paths';

/**
 * The server a `?server=` on the entry URL chooses, or undefined.
 *
 * Drive links carry it to say which server hosts the drive. The MCP consent
 * page (`/app/authorize-mcp`) carries it too, but there it names the OAuth
 * authorization server asking for approval, which can be a gateway in front
 * of the person's server (one MCP address for a whole provider). Adopting
 * that would point the app at something that serves no drives, so that page
 * never chooses a server.
 */
export function serverFromEntryUrl(href: string): string | undefined {
  let entry: URL;

  try {
    entry = new URL(href);
  } catch {
    return undefined;
  }

  if (entry.pathname.replace(/\/+$/, '') === paths.authorizeMcp) {
    return undefined;
  }

  const raw = entry.searchParams.get('server');

  if (!raw) return undefined;

  try {
    const url = new URL(raw);

    return url.protocol === 'http:' || url.protocol === 'https:'
      ? url.origin
      : undefined;
  } catch {
    return undefined;
  }
}
