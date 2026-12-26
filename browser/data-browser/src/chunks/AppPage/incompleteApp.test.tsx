// @vitest-environment jsdom
// @wc-ignore-file
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ThemeProvider } from 'styled-components';
import {
  core,
  server,
  StoreContext,
  type NativeChannel,
  type NativeLookup,
} from '@tomic/react';
import { buildTheme } from '../../styling';
import { createEmbedStore } from '../../embed/embedStore';
import { loadAppCode } from './appCode';
import { AppFrame } from './AppFrame';

vi.mock('loro-crdt/web', () => import('loro-crdt/nodejs'));

const AGENT = 'atomic:agent:pZyZYvKoOcwczHXJoYvYctgrHXn2pZ7qfeWMyoUfQ_8';
const DRIVE = 'atomic:50cViRzEn58gVUYWYypS4CRIFwx4AvFVtNjxLMCc5tg4p0DLZmnD2YV';
const id = (letter: string) => `atomic:prop:${letter.repeat(43)}`;
const COLOR = id('c');
const ENTRYPOINT = id('e');
const SOURCE = id('s');
const APP = `${DRIVE}-app`;
const SCRIPT = `${DRIVE}-script`;
const CODE = 'export const view = () => {};';

const definition = (shortname: string) => ({
  [core.properties.isA]: [core.classes.property],
  [core.properties.shortname]: shortname,
  [core.properties.datatype]: 'https://atomicdata.dev/datatypes/string',
  [core.properties.description]: shortname,
});

/** Everything there is of the app, on its server. */
const ROWS: Record<string, Record<string, unknown>> = {
  [DRIVE]: {
    [core.properties.isA]: [server.classes.drive],
    [core.properties.name]: 'Drive',
  },
  [APP]: {
    [core.properties.name]: 'App',
    [core.properties.parent]: DRIVE,
    [COLOR]: 'red',
    [ENTRYPOINT]: SCRIPT,
  },
  [SCRIPT]: {
    [core.properties.name]: 'Script',
    [core.properties.parent]: APP,
    [SOURCE]: CODE,
  },
  [COLOR]: definition('color'),
  [ENTRYPOINT]: definition('entrypoint'),
  [SOURCE]: definition('plugin-source'),
};

/**
 * A host whose device lacks `lacking`, and brings each from the server when
 * asked, unless `answers` says otherwise.
 */
async function device(
  lacking: string[],
  answers: Record<string, NativeLookup> = {},
  rows = ROWS,
) {
  const held = new Set(Object.keys(rows).filter(s => !lacking.includes(s)));
  const asked: string[] = [];
  const channel: NativeChannel = {
    async call(method, args) {
      switch (method) {
        case 'init':
          return true;
        case 'agent':
          return AGENT;
        case 'getResourcesWithSnapshots':
          return (args[0] as string[]).map(s => ({
            jsonAd: held.has(s)
              ? JSON.stringify({ '@id': s, ...rows[s] })
              : null,
            snapshot: null,
          }));

        case 'fetchMissing': {
          const [subject, drive] = args as [string, string];
          expect(drive).toBe(DRIVE);
          asked.push(subject);
          if (held.has(subject)) return 'found';
          if (answers[subject]) return answers[subject];
          held.add(subject);

          return 'found';
        }

        case 'outboxEntries':
          return [];
        default:
          return null;
      }
    },
  };
  const { store } = await createEmbedStore(channel);

  return { store, asked, load: () => loadAppCode(store, APP, DRIVE, '') };
}

afterEach(cleanup);

it('opens an app that is complete without asking for anything', async () => {
  const { load, asked } = await device([]);

  expect(await load()).toMatchObject({ script: SCRIPT });
  expect(asked).toEqual([]);
});

// Seen on a phone: the app and its `entrypoint` value were there, but not the
// definition that says which value is the entry point.
it('has the host bring a definition that is not on this device', async () => {
  const { load, asked } = await device([ENTRYPOINT]);
  const code = await load();

  expect(code).toMatchObject({ script: SCRIPT });
  expect((code as { srcDoc: string }).srcDoc).toContain(CODE);
  expect(asked).toContain(ENTRYPOINT);
});

it('brings the script and its definition too', async () => {
  const { load, asked } = await device([ENTRYPOINT, SCRIPT, SOURCE]);

  expect(await load()).toMatchObject({ script: SCRIPT });
  expect(asked).toEqual([COLOR, ENTRYPOINT, SCRIPT, SOURCE]);
});

it('goes on after a definition that is nowhere', async () => {
  const { load } = await device([COLOR, ENTRYPOINT], { [COLOR]: 'notFound' });

  expect(await load()).toMatchObject({ script: SCRIPT });
});

it('says what kept the script away', async () => {
  const { load } = await device([SCRIPT], { [SCRIPT]: 'refused' });

  expect(await load()).toMatchObject({ missing: 'refused' });
});

it('still says that an app has no entry point when it has none', async () => {
  const { [ENTRYPOINT]: _, ...app } = ROWS[APP];
  const { load } = await device([], {}, { ...ROWS, [APP]: app });

  expect(await load()).toEqual({ problem: null });
});

it('stops asking without a connection, says so, and opens on Retry', async () => {
  const answers: Record<string, NativeLookup> = {
    [COLOR]: 'unreachable',
    [ENTRYPOINT]: 'unreachable',
  };
  const { store, asked } = await device([COLOR, ENTRYPOINT], answers);

  render(
    createElement(
      StoreContext.Provider,
      { value: store },
      createElement(
        ThemeProvider,
        { theme: buildTheme(false, '#1b50d8') },
        createElement(AppFrame, { app: APP, drive: DRIVE }),
      ),
    ),
  );

  await screen.findByRole('heading', {
    name: "This app isn't complete on this device yet",
  });
  expect(screen.getByText(/server could not be reached/)).toBeTruthy();
  expect(screen.queryByText(/no entry point/)).toBeNull();
  expect(asked).toEqual([COLOR]);

  delete answers[COLOR];
  delete answers[ENTRYPOINT];
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

  expect(await screen.findByRole('button', { name: 'Open app' })).toBeTruthy();
});
