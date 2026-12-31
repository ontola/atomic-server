import { unknownSubject, useResource, useTitle } from '@tomic/react';

/**
 * What a form calls a resource: its name, or that of its class ("Recipe") when
 * it has none. Never its subject, which says nothing to a person.
 */
export function useNameInForm(subject?: string, classSubject?: string): string {
  const resource = useResource(subject ?? unknownSubject);
  const [title] = useTitle(resource);
  const ofClass = classSubject ?? resource.getClasses()[0];
  const klass = useResource(ofClass ?? unknownSubject);

  // `useTitle` makes something shorter of a subject, that is no name either.
  if (resource.title !== resource.subject) return title;

  return klass.title === klass.subject ? '' : klass.title;
}
