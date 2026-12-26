import { describe, expect, it, vi } from 'vitest';
import { server, Resource } from '@tomic/react';
import { resourceToUIPluginResource } from '../../views/PluginView/legacyViewAdapter';
import { withCreatedBy } from './createdBy';

const POLLE = 'atomic:agent:polle';

/** A resource as the browser holds it: its creator only in its genesis. */
function created(by: string | undefined) {
  const resource = new Resource('atomic:resource:doc');
  resource.loading = false;
  vi.spyOn(resource, 'getCreatedBy').mockReturnValue(by);

  return resource;
}

// A view that lists resources with who made them had to keep its own "who"
// property, which anyone can set, while the signature already proves it.
describe('createdBy for views (#3273)', () => {
  it('gives a packaged view who created a resource', () => {
    const resource = created(POLLE);
    expect(resource.get(server.properties.createdBy)).toBeUndefined();

    expect(
      resourceToUIPluginResource(resource).props[server.properties.createdBy],
    ).toBe(POLLE);
  });

  it('adds nothing when the creator is not known', () => {
    expect(resourceToUIPluginResource(created(undefined)).props).toEqual({});
  });

  // A `createdBy` value can be set by any client; the signed genesis
  // certificate, which `getCreatedBy` prefers, cannot.
  it('prefers the creator from the genesis over a createdBy value', () => {
    expect(
      withCreatedBy(created(POLLE), {
        [server.properties.createdBy]: 'atomic:agent:someone-else',
      }),
    ).toEqual({ [server.properties.createdBy]: POLLE });
  });
});
