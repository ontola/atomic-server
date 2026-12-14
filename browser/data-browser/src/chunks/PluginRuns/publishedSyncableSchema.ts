// @wc-ignore-file
import {
  core,
  Datatype,
  JSONADParser,
  propertyId,
  type Store,
} from '@tomic/lib';
import {
  deriveOntology,
  describeResourceFields,
  ontologyShortname,
  prepareDocument,
} from 'syncables/browser';
import type { SyncableApiSchema } from './syncableApiSchema';

// Only reviewed definitions can populate the shared vocabulary cache. A proxy
// can describe fields, but cannot supply arbitrary resources at public URLs.
const bundles = import.meta.glob<string>('./syncableSchemas/*.jsonad', {
  query: '?raw',
  import: 'default',
});
const base = 'https://ontola.github.io/atomic-plugins/ontology/syncables/v1';

function publishedClass(platform: string, resource: string) {
  return `${base}/${platform}/classes/${ontologyShortname(resource)}`;
}

export async function publishedSyncableSchema(
  store: Partial<Pick<Store, 'addResource'>>,
  platform: string,
  document: Record<string, unknown>,
  requiredFields: Record<string, string[]>,
  assertCurrent: () => void,
): Promise<SyncableApiSchema | undefined> {
  const bundle = bundles[`./syncableSchemas/${platform}.jsonad`];
  if (!bundle) return;
  const raw = await bundle();
  assertCurrent();
  const resources = new JSONADParser().parse(JSON.parse(raw));
  const terms = new Map(resources.map(term => [term.subject, term]));
  const classes: Record<string, string> = {};
  const resourceProperties: Record<string, Record<string, string>> = {};
  const requiredProperties: Record<string, string[]> = {};
  const prepared = prepareDocument(document);
  const declarations = prepared.components?.crudResources as Record<
    string,
    unknown
  >;

  for (const [resource, declaration] of Object.entries(declarations ?? {})) {
    const name = ontologyShortname(resource);
    const ontology = `${base}/${platform}/${name}`;
    const klass = terms.get(publishedClass(platform, resource));
    const mismatch = () =>
      new Error(
        `The integration catalog does not match the published schema for ${platform}/${resource}`,
      );
    if (
      !klass ||
      klass.get(core.properties.name) !== resource ||
      klass.get(core.properties.parent) !== ontology
    )
      throw mismatch();

    const links = new Map(
      describeResourceFields(prepared, resource).map(field => [
        field.property,
        field,
      ]),
    );
    // Platform-wide inference collapses homonymous fields of different types
    // to JSON. Each published ontology describes precisely one resource.
    const scoped = deriveOntology({
      ...prepared,
      components: {
        ...prepared.components,
        crudResources: { [resource]: declaration },
      },
    });
    const bindings: Record<string, string> = {};

    for (const field of scoped.terms) {
      if (field.kind !== 'property') continue;
      const link = links.get(field.shortname);
      const datatype = link
        ? link.cardinality === 'many'
          ? Datatype.RESOURCEARRAY
          : Datatype.ATOMIC_URL
        : field.datatype;
      const id = propertyId(ontology, field.shortname, datatype);
      if (!terms.has(id)) throw mismatch();
      bindings[field.shortname] = id;
    }

    const required = requiredFields[resource]
      .filter(key => !links.has(key))
      .map(key => bindings[key])
      .sort();
    const published = klass.get(core.properties.requires);
    if (
      !Array.isArray(published) ||
      published.length !== required.length ||
      required.some((id, i) => published[i] !== id)
    )
      throw mismatch();
    requiredProperties[resource] = required;
    classes[name] = klass.subject;
    resourceProperties[resource] = bindings;
  }

  if (!store.addResource)
    throw new Error('The integration schema cache is unavailable');

  for (const term of resources) {
    assertCurrent();
    store.addResource(term);
  }

  return {
    published: true,
    classes,
    properties: {},
    resourceProperties,
    requiredProperties,
    requiredFields,
  };
}
