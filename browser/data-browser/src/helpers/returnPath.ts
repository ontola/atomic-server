import { paths } from '../routes/paths';

const APP_LINK = `${paths.apps}?`;
const RETURN_LINKS = ['/app/authorize-mcp?', '/app/connect-agent?', APP_LINK];

/**
 * Where to go after signing in, from the `return_to` param: `agent`, a
 * connect-an-app link, or a link to an app on the Apps page. Anything else, an absolute URL included, is refused so
 * a link can never send someone elsewhere.
 */
export function parseReturnPath(value: string | null): string | undefined {
  if (value === 'agent') return paths.accountSettings;

  return value && RETURN_LINKS.some(prefix => value.startsWith(prefix))
    ? value
    : undefined;
}

/** The welcome route, which brings the person back to this page after signing in. */
export const signInPath = (here: { pathname: string; search: string }) =>
  `${paths.welcome}?return_to=${encodeURIComponent(here.pathname + here.search)}`;

/**
 * Whether a return path only needs the person's key, not their data or a
 * drive. True for all but a link to an app.
 */
export const returnNeedsKeyOnly = (returnPath: string | undefined): boolean =>
  !!returnPath && !returnPath.startsWith(APP_LINK);
