import { useMemo } from 'react';
import {
  core,
  dataBrowser,
  useLoroReady,
  useResources,
  type Resource,
} from '@tomic/react';
import { parseEntryId } from '@tomic/resource-ui/helpers/chatLog';
import { commentTarget } from '../../helpers/tasks/commentTask';
import { findItemInLoroJson } from '../../helpers/tasks/docTask';

/** Match MyTaskRow: only classless assignments can stand for a checklist item. */
function reference(task: Resource) {
  const about = task.get(dataBrowser.properties.about);
  const entry = typeof about === 'string' ? parseEntryId(about) : undefined;
  const document =
    !entry && typeof about === 'string' && !task.getClasses().length;
  const parent = task.get(core.properties.parent);
  const source = entry?.page ?? (document ? about : parent);

  return {
    task,
    entry,
    document,
    source: typeof source === 'string' ? source : '',
  };
}

function loaded(resource?: Resource) {
  return resource && !resource.loading && !resource.error
    ? resource
    : undefined;
}

function title(resource?: Resource) {
  const name = resource?.title;

  return name === resource?.subject ? undefined : name;
}

/** Keep the query on this device. Read only the assigned message or
 * checklist line, never match text in an unrelated part of its source. */
export function useTaskSearch(assigned: Resource[], query: string): Resource[] {
  const search = query.trim().toLowerCase();
  const active = !!search;
  const rows = useMemo(
    () => (active ? assigned.map(reference) : []),
    [active, assigned],
  );
  const ids = useMemo(
    () => [...new Set(rows.map(r => r.source).filter(Boolean))],
    [rows],
  );
  const sources = useResources(ids);
  const ready = useLoroReady();

  // Changing the search words shouldn't materialize whole documents again.
  const index = useMemo(() => {
    const bodies = new Map<string, unknown>();

    return rows.map(({ task, source, entry, document }) => {
      const parent = loaded(sources.get(source));
      const fields: unknown[] = [
        title(task),
        task.get(core.properties.description),
      ];
      let target: string | undefined;

      if (parent && entry) {
        target = commentTarget(parent)?.subject;
        if (ready) fields.push(parent.getChatLogEntry(entry.key)?.t);
      } else {
        fields.push(title(parent));

        if (
          ready &&
          document &&
          parent?.hasClasses(dataBrowser.classes.documentV2)
        ) {
          if (!bodies.has(source)) {
            bodies.set(source, parent.getLoroDoc()?.getMap('doc').toJSON());
          }

          fields.push(
            findItemInLoroJson(bodies.get(source), task.subject)?.text,
          );
        }
      }

      const text = fields
        .filter(f => typeof f === 'string')
        .join(' ')
        .toLowerCase();

      return { task, text, target };
    });
  }, [rows, sources, ready]);

  // A chat log page lives under the chat or points at the commented resource.
  const targetIds = useMemo(
    () => [...new Set(index.flatMap(row => (row.target ? [row.target] : [])))],
    [index],
  );
  const targets = useResources(targetIds);

  if (!search) return assigned;
  const words = search.split(/\s+/);

  return index
    .filter(({ text, target }) => {
      const context =
        target && title(loaded(targets.get(target)))?.toLowerCase();

      return words.every(
        word => text.includes(word) || context?.includes(word),
      );
    })
    .map(({ task }) => task);
}
