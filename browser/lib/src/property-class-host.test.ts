import { describe, expect, it, vi } from 'vitest';
import { core } from './ontologies/core.js';
import { propertyId } from './property-identity.js';
import { Store } from './store.js';

/**
 * A Class on another host lists its Properties by content hash. The hash names
 * no host and the own server does not fetch for a request, so a table of that
 * Class had no columns at all.
 */

const SERVER = 'https://app.example';
const HOST = 'https://terms.example';
const CLASS = `${HOST}/classes/repository`;
const ONTOLOGY = `${HOST}/repository`;
const STRING = 'https://atomicdata.dev/datatypes/string';
const PROPERTY = propertyId(ONTOLOGY, 'full-name', STRING);
const AT_HOST = `${HOST}/resource?subject=${encodeURIComponent(PROPERTY)}`;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/ad+json' },
  });

const definition = {
  '@id': PROPERTY,
  [core.properties.isA]: [core.classes.property],
  [core.properties.parent]: ONTOLOGY,
  [core.properties.shortname]: 'full-name',
  [core.properties.description]: 'Owner and name.',
  [core.properties.datatype]: STRING,
};

function storeWith(answer: (url: string) => Response, runsServer = true) {
  const store = new Store({
    serverUrl: SERVER,
    connect: false,
    runsServer: () => runsServer,
  });
  const calls: { url: string; headers: Headers }[] = [];
  vi.spyOn(console, 'error').mockImplementation(() => {});
  store.injectFetch(async (input, init) => {
    const url = String(input);
    calls.push({ url, headers: new Headers(init?.headers) });
    if (url === CLASS)
      return json({
        '@id': CLASS,
        [core.properties.isA]: [core.classes.class],
        [core.properties.requires]: [PROPERTY],
      });

    return url.startsWith(HOST) ? answer(url) : json('Not found', 404);
  });

  return { store, calls };
}

describe('a content-addressed Property of a Class on another host', () => {
  it.each([
    ['', true],
    [' when the own origin runs no server', false],
  ])('is read from the host of the Class%s', async (_, runsServer) => {
    const { store, calls } = storeWith(() => json(definition), runsServer);
    await store.fetchResourceFromServer(CLASS);

    await store.fetchResourceFromServer(PROPERTY);

    expect(await store.getProperty(PROPERTY)).toMatchObject({
      subject: PROPERTY,
      shortname: 'full-name',
      datatype: STRING,
    });
    expect(calls.map(call => call.url)).toEqual([CLASS, AT_HOST]);
    expect(calls[1].headers.has('x-atomic-signature')).toBe(false);
  });

  it('refuses a definition that does not match its ID, and asks the own server', async () => {
    const { store, calls } = storeWith(() =>
      json({ ...definition, [core.properties.shortname]: 'other' }),
    );
    await store.fetchResourceFromServer(CLASS);

    const property = await store.fetchResourceFromServer(PROPERTY);

    expect(property.error).toBeDefined();
    expect(calls.at(-1)!.url.startsWith(SERVER)).toBe(true);
  });

  it('is only asked for at a host whose Class lists it', async () => {
    const { store, calls } = storeWith(() => json(definition));

    const property = await store.fetchResourceFromServer(PROPERTY);

    expect(property.error).toBeDefined();
    expect(calls.some(call => call.url.startsWith(HOST))).toBe(false);
  });
});
