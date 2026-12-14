import { describe, expect, it } from 'vitest';
import {
  core,
  Datatype,
  ensureSchema,
  propertyId,
  type Resource,
} from '@tomic/lib';
import { fakeSchemaStore } from '../../../../lib/src/test-schema-store.js';
import { syncableApiSchema, syncableApiSchemaSpec } from './syncableApiSchema';

const github =
  'https://ontola.github.io/atomic-plugins/ontology/syncables/v1/github';
const origin = 'https://integrations.atomic.place';

function fixture() {
  const { store, resources } = fakeSchemaStore();
  resources.set('app', { [core.properties.parent]: 'drive' });
  resources.get('drive-ontology')![core.properties.parent] = 'drive';
  const cached = new Map<string, Resource>();
  const document = {
    openapi: '3.0.3',
    info: { title: 'GitHub', version: '1' },
    paths: {},
    components: {
      crudResources: {
        issue: {
          identity: {
            urlTemplate: '/issues/{number}',
            bindings: { number: { field: 'number' } },
          },
          schema: {
            type: 'object',
            properties: {
              id: { type: 'integer' },
              number: { type: 'integer' },
              title: { type: 'string' },
              user: { type: 'object' },
            },
          },
          'x-embeddedResources': {
            user: {
              cardinality: 'one',
              representation: 'object',
              resource: 'githubUser',
            },
          },
        },
        githubUser: {
          identity: {
            urlTemplate: '/user/{id}',
            bindings: { id: { field: 'id' } },
          },
          schema: {
            type: 'object',
            required: ['id', 'login'],
            properties: {
              id: { type: 'integer' },
              login: { type: 'string' },
            },
          },
        },
      },
    },
  };
  const load = (initialize: boolean, check?: () => void) =>
    syncableApiSchema(
      { ...store, addResource: term => cached.set(term.subject, term) },
      'drive',
      'app',
      origin,
      'github',
      document,
      initialize,
      check,
    );

  return { document, cached, load, store, resources };
}

describe('published IAP vocabulary', () => {
  it('uses the same published terms in setup and a cold worker without drive writes', async () => {
    const { resources, cached, load } = fixture();
    const before = structuredClone(resources);
    const schema = await load(true);
    expect(schema.classes).toEqual({
      issue: github + '/classes/issue',
      githubuser: github + '/classes/githubuser',
    });
    expect(schema.properties).toEqual({});
    const fields = schema.resourceProperties!;
    expect(fields.issue.title).toBe(
      propertyId(github + '/issue', 'title', Datatype.STRING),
    );
    expect(fields.issue.id).not.toBe(fields.githubUser.id);
    expect(fields.issue.user).toBe(
      propertyId(github + '/issue', 'user', Datatype.ATOMIC_URL),
    );
    expect(schema.requiredProperties!.githubUser).toEqual(
      [fields.githubUser.id, fields.githubUser.login].sort(),
    );
    expect(
      cached.get(schema.classes.issue)?.get(core.properties.constraints),
    ).toMatchObject({
      [fields.issue.user]: { class: schema.classes.githubuser },
    });
    expect(
      cached.get(github + '/issue')?.get(core.properties.properties),
    ).toContain(fields.issue.title);
    cached.clear();
    expect(await load(false)).toEqual(schema);
    expect(cached.has(fields.issue.title)).toBe(true);
    expect(resources).toEqual(before);
  });

  it('preserves installed local IDs even when the provider now has a public schema', async () => {
    const { document, store, load, cached } = fixture();
    const spec = syncableApiSchemaSpec(origin, 'github', document);
    const local = await ensureSchema(store, 'drive', spec.spec);
    const schema = await load(true);
    expect(schema.classes.issue).toBe(local.classes[spec.classKeys.issue]);
    expect(schema.resourceProperties!.issue.title).toBe(
      local.properties[spec.propertyKeys.title],
    );
    expect(await load(false)).toEqual(schema);
    expect(cached.size).toBe(0);
  });

  it('refuses incompatible catalog types before publishing any cache or drive entries', async () => {
    const { document, resources, load, cached } = fixture();
    const before = structuredClone(resources);
    document.components.crudResources.issue.schema.properties.title.type =
      'integer';
    await expect(load(true)).rejects.toThrow('does not match');
    expect(cached.size).toBe(0);
    expect(resources).toEqual(before);
  });
});
