import { core, server, type Resource } from '@tomic/react';
import { includesQuery, type ChatMatch } from './chatMatches';

export type PaletteResult =
  | { kind: 'chat'; match: ChatMatch }
  | { kind: 'result'; subject: string };

// Match the title fields shown by useTitle. Resource.title can fall back to
// the description or even the subject, neither of which is a title match.
function matchesTitle(resource: Resource | undefined, query: string): boolean {
  if (!resource) return false;
  const title =
    resource.get(core.properties.name) ??
    resource.get(core.properties.shortname) ??
    resource.get(server.properties.filename);

  return typeof title === 'string' && includesQuery(title, query);
}

/**
 * Keep chat titles and DM names first. Only move a drive hit ahead of chat
 * messages when its title matches. Preserve the search ranking within each
 * group and the original order when there are no message hits.
 */
export function paletteResults(
  query: string,
  chats: ChatMatch[],
  subjects: string[],
  resources: ReadonlyMap<string, Resource>,
) {
  const names: PaletteResult[] = [];
  const messages: PaletteResult[] = [];
  const titles: PaletteResult[] = [];
  const rest: PaletteResult[] = [];

  for (const match of chats) {
    const group = match.via === 'name' ? names : messages;
    group.push({ kind: 'chat', match });
  }

  for (const subject of subjects) {
    const promote =
      messages.length > 0 && matchesTitle(resources.get(subject), query);
    const group = promote ? titles : rest;
    group.push({ kind: 'result', subject });
  }

  return {
    hits: [...names, ...titles, ...messages, ...rest],
    mixed: titles.length > 0,
  };
}
