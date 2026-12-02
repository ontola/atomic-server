// @wc-ignore-file
import { paths } from '../../routes/paths';

/** The canonical app URL, plus capture fields supplied by this navigation. */
export function appLaunchInfo(app: string, location: URL) {
  const canonical = new URL(paths.show, location.origin);
  canonical.searchParams.set('subject', app);

  const query: Record<string, string> = {};

  if (isAppRoute(app, location)) {
    for (const [key, limit] of [
      ['url', 4096],
      ['title', 512],
      ['description', 2048],
      ['note', 1024],
    ] as const) {
      const values = location.searchParams.getAll(key);

      if (values.length === 1 && values[0].length <= limit) {
        query[key] = values[0];
      }
    }
  }

  return { url: canonical.href, query };
}

/** Change only the selected app's note, retaining other launch inputs. */
export function appNoteRoute(app: string, location: URL, note: unknown): URL {
  if (!isAppRoute(app, location))
    throw new Error('The app route is unavailable');

  if (note !== null && (typeof note !== 'string' || note.length > 1024)) {
    throw new Error('Invalid app note link');
  }

  const updated = new URL(location.href);
  if (note === null) updated.searchParams.delete('note');
  else updated.searchParams.set('note', note);

  return updated;
}

function isAppRoute(app: string, location: URL) {
  const subjects = location.searchParams.getAll('subject');

  return (
    location.pathname === paths.show &&
    subjects.length === 1 &&
    subjects[0] === app
  );
}
