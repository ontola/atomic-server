// @wc-ignore-file
import {
  Collection,
  commits,
  core,
  dataBrowser,
  Datatype,
  isJSONObject,
  isJSONValue,
  sameAgent,
  urls,
  type JSONValue,
  type Resource,
  type Store,
} from '@tomic/react';
import type { CollectionViewRelation } from '../collectionView.js';
import { useLastSeenCommentCounts } from '../hooks/useLastSeenComments.js';
import { hideMigrated, mergePages, scopeKey, toEntryId } from './chatLog.js';

const driveProperty = 'https://atomicdata.dev/properties/drive';

export function relatedSourceSubjects(
  resource: Resource,
  property: string,
): string[] {
  const value = resource.get(property);

  return (Array.isArray(value) ? value : [value]).flatMap(item => {
    const subject =
      item !== undefined && isJSONObject(item) ? item['@id'] : item;

    return typeof subject === 'string' ? [subject] : [];
  });
}

/** Validate custom inverse links against the Atomic property definition. */
export async function assertRelatedLink(
  store: Store,
  property: string,
): Promise<void> {
  // The host ships this definition as part of the chat ontology.
  if (property === dataBrowser.properties.about) return;

  const { datatype } = await store.getProperty(property);

  if (datatype !== Datatype.ATOMIC_URL && datatype !== Datatype.RESOURCEARRAY) {
    throw new Error('A related-resource property must link to resources.');
  }
}

export interface RelatedResource {
  subject: string;
  props: Record<string, JSONValue>;
  createdAt: number;
}

/** A cached resource can outlive an account change. Check current grants before
 * projecting any data from it. Also follow the drive grants used by the server. */
export function relatedReadAccess(store: Store, agent: string | undefined) {
  const loaded = new Map<string, Promise<Resource>>();

  const load = (subject: string) => {
    let pending = loaded.get(subject);

    if (!pending) {
      pending = store.getResource(subject);
      loaded.set(subject, pending);
    }

    return pending;
  };

  return async (resource: Resource): Promise<boolean> => {
    const seen = new Set<string>();
    const pending = [resource];

    while (pending.length && seen.size < 64) {
      const current = pending.pop()!;
      if (current.error || seen.has(current.subject)) continue;
      seen.add(current.subject);
      if (agent && sameAgent(current.subject, agent)) return true;
      const granted = [core.properties.read, core.properties.write].some(
        property =>
          relatedSourceSubjects(current, property).some(
            subject =>
              subject === urls.instances.publicAgent ||
              (agent && sameAgent(subject, agent)),
          ),
      );
      if (granted) return true;

      for (const key of [core.properties.parent, driveProperty]) {
        const subject = current.get(key);
        if (typeof subject === 'string' && !seen.has(subject))
          pending.push(await load(subject));
      }
    }

    return false;
  };
}

export function useRelatedResourceReadState() {
  const [lastSeen] = useLastSeenCommentCounts();

  return lastSeen;
}

export function summarizeRelatedResources(
  relation: CollectionViewRelation,
  count: number,
  lastSeen: number | undefined,
) {
  return hasMessageEntries(relation)
    ? { count, hasUnseen: count > (lastSeen ?? 0) }
    : { count };
}

/** The logical Message relation spans both Message resources and ChatLog pages. */
export function hasMessageEntries(relation: CollectionViewRelation): boolean {
  return (
    relation.property === dataBrowser.properties.about &&
    relation.class === dataBrowser.classes.message
  );
}

export function matchesRelatedClass(
  relation: CollectionViewRelation,
  resource: Resource,
): boolean {
  return (
    resource.hasClasses(relation.class) ||
    (hasMessageEntries(relation) &&
      resource.hasClasses(dataBrowser.classes.chatLog))
  );
}

/** Read the inverse relation within the source table's drive. The data format
 * adapter merges old Messages with their replacement log entries. */
export async function readRelatedResources(
  store: Store,
  relation: CollectionViewRelation,
  source: string,
  drive: string,
  canRead: (resource: Resource) => Promise<boolean>,
  active: () => boolean,
): Promise<RelatedResource[]> {
  const valid = async (target: Resource, targetClass: string) => {
    if (!active() || target.error || !target.hasClasses(targetClass))
      return false;
    if (
      !relatedSourceSubjects(target, relation.property).some(
        subject => store.normalizeSubject(subject) === source,
      )
    )
      return false;
    const targetDrive =
      target.get(driveProperty) ?? store.driveOfSubject(target.subject);

    return (
      typeof targetDrive === 'string' &&
      store.normalizeSubject(targetDrive) === drive &&
      canRead(target)
    );
  };

  const read = async (targetClass: string, knownLogPages = false) => {
    const collection = new Collection(
      store,
      store.getServerUrl(),
      {
        drive,
        property: relation.property,
        value: source,
        page_size: '100',
        include_nested: false,
        filters: [{ property: core.properties.isA, value: targetClass }],
      },
      true,
      { preferServer: knownLogPages },
    );
    await collection.refresh();
    if (!active()) return [];
    const members = await collection.getAllMembers();
    const subjects = [
      ...new Set(
        (knownLogPages
          ? mergePages(store, scopeKey(relation.property, source), members)
          : members
        ).map(subject => store.normalizeSubject(subject)),
      ),
    ];
    const results: Resource[] = [];

    for (let i = 0; i < subjects.length && active(); i += 25) {
      const batch = await Promise.all(
        subjects.slice(i, i + 25).map(async subject => {
          const resource = await store.getResource(subject);

          return (await valid(resource, targetClass)) ? resource : undefined;
        }),
      );
      results.push(...batch.filter(resource => resource !== undefined));
    }

    return results;
  };

  const [resources, pages] = await Promise.all([
    read(relation.class),
    hasMessageEntries(relation) ? read(dataBrowser.classes.chatLog, true) : [],
  ]);
  const log = new Map<string, RelatedResource>();

  for (const page of pages) {
    for (const { key, entry } of page.listChatLogEntries()) {
      if (log.has(key)) continue;
      const fields: Record<string, JSONValue | undefined> = {
        [core.properties.isA]: [relation.class],
        [relation.property]: source,
        [core.properties.description]: entry.t,
        [commits.properties.createdAt]: entry.c,
        [commits.properties.signer]: entry.a,
        [dataBrowser.properties.replyTo]: entry.r,
      };
      log.set(key, {
        subject: toEntryId(page.subject, key),
        createdAt: entry.c,
        props: Object.fromEntries(
          relation.fields.flatMap(field =>
            fields[field] === undefined ? [] : [[field, fields[field]]],
          ),
        ),
      });
    }
  }

  const ids = hideMigrated(
    resources.map(resource => ({
      id: resource.subject,
      at: resource.getCreatedAt() ?? 0,
    })),
    new Set(log.keys()),
  ).shown;
  const visible = new Set(ids.map(item => item.id));
  const stored = resources
    .filter(resource => visible.has(resource.subject))
    .map(resource => ({
      subject: resource.subject,
      createdAt: resource.getCreatedAt() ?? 0,
      props: Object.fromEntries(
        Object.entries(resource.getPropVals()).flatMap(([field, value]) =>
          relation.fields.includes(field) && isJSONValue(value)
            ? [[field, value] as const]
            : [],
        ),
      ),
    }));

  return [...stored, ...log.values()].sort(
    (a, b) =>
      b.createdAt - a.createdAt ||
      (a.subject < b.subject ? -1 : a.subject === b.subject ? 0 : 1),
  );
}
