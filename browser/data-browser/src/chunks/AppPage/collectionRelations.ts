// @wc-ignore-file
import { core, type Resource, type Store } from '@tomic/lib';
import type {
  CollectionViewBundle,
  CollectionViewHost,
} from '@tomic/resource-ui/collectionView';
import {
  assertRelatedLink,
  matchesRelatedClass,
  readRelatedResources,
  relatedReadAccess,
  relatedSourceSubjects,
  summarizeRelatedResources,
} from '@tomic/resource-ui/helpers/relatedResources';

const driveProperty = 'https://atomicdata.dev/properties/drive';
const maxSubjects = 32;
const maxPageSize = 50;

export function createCollectionRelations(
  store: Store,
  relations: CollectionViewBundle['related'],
  lastSeen: () => Readonly<Record<string, number>>,
) {
  const watched = new Map<string, Set<string>>();
  const knownTargets = new Set<string>();

  return {
    matches(resource: Resource): boolean {
      if (knownTargets.has(resource.subject)) return true;

      return Object.entries(relations ?? {}).some(([alias, relation]) => {
        const source = watched.get(alias);

        return (
          source &&
          matchesRelatedClass(relation, resource) &&
          relatedSourceSubjects(resource, relation.property).some(subject =>
            source.has(store.normalizeSubject(subject)),
          )
        );
      });
    },
    async read(
      context: CollectionViewHost,
      args: Record<string, unknown>,
      active: () => boolean,
    ) {
      const { alias, action } = args;

      if (
        typeof alias !== 'string' ||
        !relations ||
        !Object.hasOwn(relations, alias)
      ) {
        throw new Error(
          'This relation is unavailable for the collection view.',
        );
      }

      const relation = relations[alias];
      const summary = action === 'relatedSummary';
      const input = summary ? args.subjects : [args.subject];

      if (
        !Array.isArray(input) ||
        input.length > maxSubjects ||
        !input.every(
          id => typeof id === 'string' && id.length > 0 && id.length <= 2048,
        )
      ) {
        throw new Error('Invalid collection row subjects.');
      }

      const subjects = [
        ...new Set(input.map(id => store.normalizeSubject(id as string))),
      ];
      const limit = args.limit ?? maxPageSize;
      const after = args.cursor;

      if (
        !summary &&
        (typeof limit !== 'number' ||
          !Number.isInteger(limit) ||
          limit < 1 ||
          limit > maxPageSize ||
          (after !== undefined &&
            (typeof after !== 'string' || after.length > 4096)))
      ) {
        throw new Error('Invalid related resources page.');
      }

      const members = new Set(
        (await context.collection.getAllMembers()).map(id =>
          store.normalizeSubject(id),
        ),
      );
      const agent = store.getAgent();
      const canRead = relatedReadAccess(store, agent?.subject);
      const ownedDrive =
        context.table.get(driveProperty) ??
        context.collection.drive ??
        store.driveOfSubject(context.table.subject);

      if (
        typeof ownedDrive !== 'string' ||
        ownedDrive === context.table.subject
      ) {
        throw new Error('The active collection drive is unavailable.');
      }

      const drive = store.normalizeSubject(ownedDrive);
      const alive = () => active() && agent === store.getAgent();

      if (!alive() || subjects.some(subject => !members.has(subject))) {
        throw new Error('This row is outside the active collection.');
      }

      await assertRelatedLink(store, relation.property);
      const selected = watched.get(alias) ?? new Set<string>();
      watched.set(alias, selected);

      const readRow = async (id: string) => {
        if (!alive() || !members.has(id))
          throw new Error('This row is outside the active collection.');
        const row = await store.getResource(id);

        if (
          row.error ||
          row.subject === context.table.subject ||
          !row.hasClasses(context.tableClass.subject) ||
          row.get(core.properties.parent) !== context.table.subject ||
          !(await canRead(row)) ||
          !alive()
        ) {
          throw new Error('This row is outside the active collection.');
        }

        selected.add(id);
        const items = await readRelatedResources(
          store,
          relation,
          id,
          drive,
          canRead,
          alive,
        );
        for (const item of items) knownTargets.add(item.subject.split('#')[0]);

        return items;
      };

      if (summary) {
        const seen = lastSeen();
        const results: Record<string, { count: number; hasUnseen?: boolean }> =
          Object.create(null);

        for (let i = 0; i < subjects.length; i += 4) {
          await Promise.all(
            subjects.slice(i, i + 4).map(async id => {
              const items = await readRow(id);
              results[id] = summarizeRelatedResources(
                relation,
                items.length,
                seen[id],
              );
            }),
          );
        }

        return results;
      }

      const items = await readRow(subjects[0]);
      const previous =
        after === undefined
          ? -1
          : items.findIndex(item => item.subject === after);
      if (after !== undefined && previous < 0)
        throw new Error('This related resources cursor has expired.');
      const start = previous + 1;
      const page = items.slice(start, start + Number(limit));

      return {
        items: page,
        nextCursor:
          start + page.length < items.length ? page.at(-1)?.subject : undefined,
      };
    },
  };
}
