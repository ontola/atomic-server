import { describe, expect, it } from 'vitest';
import { core, urls, type Resource, type Store } from '@tomic/react';
import {
  findDriveMembers,
  rankMentions,
} from '@tomic/resource-ui/helpers/mentionSearch';

describe('rankMentions', () => {
  const r = (subject: string, classes: string[] = []) =>
    ({
      subject,
      hasClasses: (...c: string[]) => c.every(x => classes.includes(x)),
    }) as unknown as Resource;

  const michiel = r('did:ad:agent:michiel');
  const ingh = r('did:ad:agent:ingh');
  const doc = r('did:ad:doc');
  const legacyAgent = r('https://example.com/agents/x', [core.classes.agent]);

  it('puts people before documents, each once', () => {
    const ranked = rankMentions([michiel], [doc, ingh, michiel, legacyAgent]);

    expect(ranked.map(x => [x.resource.subject, x.isPerson])).toEqual([
      ['did:ad:agent:michiel', true],
      ['did:ad:agent:ingh', true],
      ['https://example.com/agents/x', true],
      ['did:ad:doc', false],
    ]);
  });

  it('keeps the people in place when search hits arrive later', () => {
    const first = rankMentions([michiel], []).map(x => x.resource);
    const later = rankMentions([michiel], [doc]).map(x => x.resource);

    expect(later.slice(0, first.length)).toEqual(first);
  });
});

describe('findDriveMembers', () => {
  const resources: Record<string, Record<string, unknown>> = {
    'did:ad:drive': {
      [core.properties.write]: ['did:ad:agent:me', 'did:ad:agent:mira'],
      [core.properties.read]: [urls.instances.publicAgent, 'did:ad:agent:bo'],
    },
    'did:ad:agent:me': { [core.properties.name]: 'Mira Me' },
    'did:ad:agent:mira': { [core.properties.name]: 'Mira' },
    'did:ad:agent:bo': { [core.properties.name]: 'Bo' },
  };
  const store = {
    getResource: async (subject: string) => ({
      subject,
      error: undefined,
      get: (prop: string) => resources[subject]?.[prop],
    }),
  } as unknown as Store;

  it('offers the members that match, not you', async () => {
    const found = await findDriveMembers(
      store,
      'did:ad:drive',
      'mir',
      'did:ad:agent:me',
    );

    expect(found.map(r => r.subject)).toEqual(['did:ad:agent:mira']);
  });

  it('offers nobody before anything is typed', async () => {
    expect(await findDriveMembers(store, 'did:ad:drive', ' ')).toEqual([]);
  });
});
