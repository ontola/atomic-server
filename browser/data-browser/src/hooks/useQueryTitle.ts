import {
  Client,
  core,
  type Resource,
  useResource,
  useString,
} from '@tomic/react';

/** Describe the /query endpoint without putting its encoded URL in the UI.
 * Saved collections have their own editable titles, even when paginated.
 */
export function useQueryTitle(resource: Resource): string | undefined {
  const { subject } = resource;
  const url =
    subject.includes('/query') && URL.canParse(subject)
      ? new URL(subject)
      : undefined;
  const query = url?.pathname === '/query' ? url.searchParams : undefined;
  const property = query?.get('property');
  const value = query?.get('value');
  const byParent = property === core.properties.parent;
  const byClass = property === core.properties.isA;
  const target = useResource(
    (byParent || byClass) && value && Client.isValidSubject(value)
      ? value
      : undefined,
    { allowIncomplete: true },
  );
  const [name] = useString(target, core.properties.name);
  const [shortname] = useString(target, core.properties.shortname);
  const label = name || shortname;

  if (!query) return undefined;
  if (label && byParent) return `Contents of ${label}`;
  if (label && byClass) return `Results for ${label}`;

  return 'Query results';
}
