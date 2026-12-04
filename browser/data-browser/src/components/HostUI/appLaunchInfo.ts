// @wc-ignore-file
import { paths } from '../../routes/paths';

/** The canonical app URL, plus capture fields supplied by this navigation. */
export function appLaunchInfo(app: string, location: URL) {
  const canonical = new URL(paths.show, location.origin);
  canonical.searchParams.set('subject', app);

  const query: Record<string, string> = {};

  if (
    location.pathname === canonical.pathname &&
    location.searchParams.get('subject') === app
  ) {
    for (const [key, limit] of [
      ['url', 4096],
      ['title', 512],
      ['description', 2048],
    ] as const) {
      const values = location.searchParams.getAll(key);

      if (values.length === 1 && values[0].length <= limit) {
        query[key] = values[0];
      }
    }
  }

  return { url: canonical.href, query };
}
