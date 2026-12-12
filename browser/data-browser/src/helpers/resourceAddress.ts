import { Client, identifierBody, isHttpSubject } from '@tomic/lib';
import { paths } from '../routes/paths';

const resourceRoutes = new Set<string>([
  paths.show,
  paths.edit,
  paths.data,
  paths.history,
  paths.share,
]);

/** Unwrap browser links without stripping query parameters from real subjects. */
export function resourceAddress(input: string, kind: 'drive' | 'resource') {
  const address = input.trim();
  const url =
    address.startsWith('/app/') ||
    isHttpSubject(address) ||
    address.startsWith('tauri:')
      ? URL.parse(address, window.location.href)
      : undefined;
  const subject =
    url && resourceRoutes.has(url.pathname)
      ? url.searchParams.get('subject')?.trim()
      : address;
  if (!subject || /\s/.test(subject)) return;

  const id = identifierBody(subject);
  if (id !== undefined) return id ? subject : undefined;
  if (isHttpSubject(subject) && URL.canParse(subject)) return subject;

  // Only the resource browser resolves paths relative to its own server.
  if (
    kind === 'resource' &&
    (subject.startsWith('/') || subject.startsWith('internal:')) &&
    Client.isValidSubject(subject)
  )
    return subject;
}
