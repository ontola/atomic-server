// @wc-ignore-file
import {
  blobSubjectFromDownloadUrl,
  core,
  Datatype,
  datatypeFromUrl,
  getEffectiveConstraint,
  isAgentSubject,
  server,
  type Core,
  type JSONValue,
  type OptionalClass,
  type Resource,
  type Store,
  type UnknownClass,
} from '@tomic/react';
import { withConstraint } from '@tomic/resource-ui/helpers/withConstraint';
import type { AppReads } from '@chunks/AppPage/appReads';

/** Asks before another server is contacted, and throws when that is refused. */
export type Contacts = Pick<AppReads, 'reach' | 'reachLoad'>;

const DRIVE = 'https://atomicdata.dev/properties/drive';
const BLOB = 'https://atomicdata.dev/properties/blob';
/** As far up as `Resource.canWrite` goes. */
const MAX_DEPTH = 64;

export const columnsOf = (rowClass: Resource): string[] => [
  ...rowClass.getSubjects(core.properties.requires),
  ...rowClass.getSubjects(core.properties.recommends),
];

/** Asks for `subjects` and for all they are in, which says who may write them. */
export async function reachUp(
  store: Store,
  contacts: Contacts,
  subjects: string[],
): Promise<void> {
  const seen = new Set<string>();
  let level = [...new Set(subjects)];

  for (let depth = 0; level.length > 0 && depth <= MAX_DEPTH; depth++) {
    level.forEach(subject => seen.add(subject));
    const found = await lookUp(store, contacts, level);
    const above = found.flatMap(resource =>
      resource && !isAgentSubject(resource.subject)
        ? [resource.get(DRIVE), resource.get(core.properties.parent)]
        : [],
    );
    level = [...new Set(textsOf(above))].filter(each => !seen.has(each));
  }
}

/**
 * Asks for what the fields of a form look up or load when they are drawn: the
 * columns of the class, their classes and options, and in the values what they
 * link to, the preview of a file and the images in Markdown. Any other value is
 * only shown, so a link in a text is no question.
 */
export async function reachFields(
  store: Store,
  contacts: Contacts,
  classSubject: string,
  values: Record<string, JSONValue>,
): Promise<void> {
  const [rowClass] = await lookUp(store, contacts, [classSubject]);
  const columns = [
    ...new Set([
      ...(rowClass ? columnsOf(rowClass) : []),
      ...Object.keys(values),
    ]),
  ];
  const named: string[] = [];
  const linked: string[] = [];
  const files: string[] = [];
  const images: string[] = [];

  const properties = await lookUp<Core.Property>(store, contacts, columns);

  for (const [i, column] of columns.entries()) {
    // Read as `useProperty` does, which is less strict than `getProperty`.
    const props = properties[i]?.props;
    // A calculated column has no field in a draft.
    if (!props || props.isDynamic) continue;

    // As `InputSwitcher` picks the field.
    const datatype = datatypeFromUrl(props.datatype);
    const { classType, allowsOnly } = withConstraint(
      {
        subject: column,
        datatype,
        shortname: props.shortname,
        description: props.description,
        classType: props.classtype,
        allowsOnly: props.allowsOnly,
      },
      getEffectiveConstraint(store, [classSubject], column),
    );
    const texts = textsOf([values[column]].flat());

    if (datatype === Datatype.MARKDOWN) {
      for (const text of texts) images.push(...(await imagesIn(text)));
    } else if (
      datatype === Datatype.ATOMIC_URL ||
      datatype === Datatype.RESOURCEARRAY
    ) {
      named.push(...textsOf([classType, ...(allowsOnly ?? [])]));

      if (datatype === Datatype.RESOURCEARRAY && allowsOnly?.length)
        named.push(...texts);
      else if (
        datatype === Datatype.ATOMIC_URL &&
        classType === server.classes.file
      )
        files.push(...texts);
      else linked.push(...texts);
    }
  }

  await contacts.reach(named);
  await reachUp(store, contacts, linked);

  for (const file of await lookUp(store, contacts, files)) {
    const [address] = textsOf([file?.get(server.properties.downloadUrl)]);
    const [blob] = textsOf([file?.get(BLOB)]);
    if (address) await contacts.reachLoad(address, blob);
  }

  for (const image of images)
    await contacts.reachLoad(image, blobSubjectFromDownloadUrl(image));
}

/** Each of `subjects`, or undefined for one that cannot be found. */
async function lookUp<C extends OptionalClass = UnknownClass>(
  store: Store,
  contacts: Contacts,
  subjects: string[],
): Promise<(Resource<C> | undefined)[]> {
  await contacts.reach(subjects);

  return Promise.all(
    subjects.map(async subject => {
      const found = await store.getResource<C>(subject).catch(() => undefined);

      return found?.error ? undefined : found;
    }),
  );
}

/** Every way to write an image has one of these, so most texts need no parser. */
const MAY_HOLD_IMAGE = /!\[|</;

async function imagesIn(markdown: string): Promise<string[]> {
  if (!MAY_HOLD_IMAGE.test(markdown)) return [];
  const { imagesInMarkdown } =
    await import('@tomic/resource-ui/chunks/RTE/markdownImages');

  return imagesInMarkdown(markdown);
}

const textsOf = (values: unknown[]): string[] =>
  values.filter((each): each is string => typeof each === 'string' && !!each);
