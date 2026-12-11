import { describe, expect, it, vi } from 'vitest';
import { core, dataBrowser, Datatype, JSONADParser, Store } from '@tomic/lib';
import type { Resource } from '@tomic/react';
import {
  agentChoices,
  includesAgent,
  isIssuedAgent,
  offersAssignMe,
  orderAgentOptions,
} from './agentChoices.js';
import { assignAgent } from '../components/forms/ValueForm/AssignMeButton.js';

const KEY = 'JaeewcPFRve6aYf9afTptbrvDhAwjyK8L2pnRkR8mVA';
const ME = `atomic:agent:${KEY}`;
const ME_LEGACY = `did:ad:agent:${KEY}`;
const SANNE = 'did:ad:agent:sanne';
const POLLE = 'did:ad:agent:polle';
const APP = 'did:ad:agent:inspektor';
const ASSIGNEES = 'https://atomicdata.dev/task/v1/assignees';

function agentResources(): Map<string, Resource> {
  const store = new Store({ serverUrl: 'https://server.example' });
  const parser = new JSONADParser();
  const agents = [
    { '@id': ME, [core.properties.name]: 'Joep' },
    { '@id': SANNE, [core.properties.name]: 'Sanne de Vries' },
    {
      '@id': APP,
      [core.properties.name]: 'Inspektor (app)',
      // What `issueAccessAgent` records on an app's identity.
      [dataBrowser.properties.resources]: ['did:ad:the-app'],
    },
  ];
  const map = new Map<string, Resource>();

  for (const json of agents) {
    for (const r of parser.parse(
      { ...json, [core.properties.isA]: [core.classes.agent] },
      json['@id'],
    )) {
      store.addResource(r);
    }

    map.set(json['@id'], store.getResourceLoading(json['@id']));
  }

  return map;
}

describe('agentChoices', () => {
  it('offers me first, then the drive members, once each', () => {
    expect(agentChoices(ME, [SANNE, ME], [POLLE, SANNE])).toEqual([
      ME,
      SANNE,
      POLLE,
    ]);
  });

  it('leaves out the public agent', () => {
    const publicAgent = 'https://atomicdata.dev/agents/publicAgent';

    expect(agentChoices(undefined, [], [publicAgent, SANNE])).toEqual([SANNE]);
  });

  it('counts the legacy did:ad spelling of me as me', () => {
    expect(agentChoices(ME, [ME_LEGACY, SANNE], [])).toEqual([ME, SANNE]);
  });
});

describe('orderAgentOptions', () => {
  it('lists people before what search found, and app identities last', () => {
    const resources = agentResources();

    // The drive-scoped search finds only the app identity: it lives in the
    // drive's App identities folder, while people's agents do not.
    expect(orderAgentOptions([ME, SANNE], [APP], resources)).toEqual([
      ME,
      SANNE,
      APP,
    ]);
  });

  it('moves an app identity granted on the drive below the people', () => {
    const resources = agentResources();

    expect(orderAgentOptions([ME, APP, SANNE], [], resources)).toEqual([
      ME,
      SANNE,
      APP,
    ]);
  });

  it('lists an agent once when search returns it in the other spelling', () => {
    expect(orderAgentOptions([ME], [ME_LEGACY], new Map())).toEqual([ME]);
  });
});

describe('isIssuedAgent', () => {
  it('tells an app identity from a person', () => {
    const resources = agentResources();

    expect(isIssuedAgent(resources.get(APP))).toBe(true);
    expect(isIssuedAgent(resources.get(SANNE))).toBe(false);
    expect(isIssuedAgent(undefined)).toBe(false);
  });
});

describe('offersAssignMe', () => {
  const agentList = {
    datatype: Datatype.RESOURCEARRAY,
    classType: core.classes.agent,
  };

  it('offers it for a list of Agents, like assignees', () => {
    expect(offersAssignMe({ subject: ASSIGNEES, ...agentList })).toBe(true);
  });

  it('never for rights, which belong in the Share dialog', () => {
    expect(
      offersAssignMe({ subject: core.properties.write, ...agentList }),
    ).toBe(false);
    expect(
      offersAssignMe({ subject: core.properties.read, ...agentList }),
    ).toBe(false);
  });

  it('not for a single Agent or a list of something else', () => {
    expect(
      offersAssignMe({
        subject: ASSIGNEES,
        datatype: Datatype.ATOMIC_URL,
        classType: core.classes.agent,
      }),
    ).toBe(false);
    expect(
      offersAssignMe({
        subject: ASSIGNEES,
        datatype: Datatype.RESOURCEARRAY,
        classType: core.classes.class,
      }),
    ).toBe(false);
  });
});

describe('assignAgent', () => {
  function fakeResource(initial?: string[]) {
    let value = initial;

    return {
      get: vi.fn(() => value),
      set: vi.fn(async (_: string, v: string[]) => {
        value = v;
      }),
      save: vi.fn(async () => 'persisted'),
    };
  }

  it('adds me to an empty list and saves, in one call', async () => {
    const resource = fakeResource();

    await assignAgent(resource as unknown as Resource, ASSIGNEES, ME);

    expect(resource.set).toHaveBeenCalledWith(ASSIGNEES, [ME]);
    expect(resource.save).toHaveBeenCalledTimes(1);
  });

  it('keeps the others who are assigned', async () => {
    const resource = fakeResource([SANNE]);

    await assignAgent(resource as unknown as Resource, ASSIGNEES, ME);

    expect(resource.set).toHaveBeenCalledWith(ASSIGNEES, [SANNE, ME]);
  });

  it('does nothing when I am already assigned, in either spelling', async () => {
    const resource = fakeResource([ME_LEGACY]);

    await assignAgent(resource as unknown as Resource, ASSIGNEES, ME);

    expect(resource.set).not.toHaveBeenCalled();
    expect(resource.save).not.toHaveBeenCalled();
    expect(includesAgent([ME_LEGACY], ME)).toBe(true);
  });
});
