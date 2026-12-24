// @vitest-environment jsdom
import { core } from '@tomic/react';
import type { FormBlock } from '@tomic/form-renderer';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildFormDefinitionClientSide } from '../../FormBuilder/buildFormDefinition';
// @ts-expect-error A starter's app is plain JS.
import { view as checkin } from './apps/checkin.js';
import { openStarterApp } from './apps/openStarterApp.testing';
import { buildOnDatabase } from './buildStarter.testing';
import { eventStarter } from './event';

vi.mock('loro-crdt/web', () => import('loro-crdt/nodejs'));

type Built = Awaited<ReturnType<typeof buildOnDatabase>>;
type App = Awaited<ReturnType<typeof openStarterApp>>;

/** The starter, with other guests when given. */
const build = (rows?: Array<Record<string, string | number | boolean>>) => {
  const starter = eventStarter();

  return buildOnDatabase({
    ...starter,
    parts: starter.parts.map(part =>
      rows && part.key === 'guests' && part.kind === 'table'
        ? { ...part, rows }
        : part,
    ),
  });
};

/** Making one takes seconds, so tests that change nothing share this one. */
let shared: Built;

beforeAll(async () => {
  shared = await build();
}, 60_000);

/** Every app opened here polls; stop that when its test ends. */
const timers: Array<ReturnType<typeof setInterval>> = [];
let poll: () => void = () => {};

async function open(
  built: Built,
  opts: Parameters<typeof openStarterApp>[3] = {},
) {
  const real = globalThis.setInterval;
  vi.spyOn(globalThis, 'setInterval').mockImplementation(((
    handler: () => void,
    ms?: number,
  ) => {
    if (ms === 5000) poll = handler;
    const timer = real(handler, ms);
    timers.push(timer);

    return timer;
  }) as typeof setInterval);
  const app = await openStarterApp(built, 'checkin', checkin, opts);

  return app;
}

afterEach(() => {
  timers.splice(0).forEach(clearInterval);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const guests = (app: App) =>
  [...app.root.querySelectorAll('.ci-guest')] as HTMLButtonElement[];
const names = (app: App) =>
  guests(app).map(g => g.querySelector('.ci-name')!.textContent);
const guest = (app: App, name: string) =>
  guests(app).find(g => g.textContent!.includes(name))!;
const counter = (app: App) =>
  app.root.querySelector('[role=status].ci-sr')!.textContent;
const note = (app: App) => app.root.querySelector('.ci-note')!.textContent;

function type(app: App, text: string) {
  const input = app.root.querySelector('input')!;
  input.value = text;
  input.dispatchEvent(new Event('input'));
}

/** What the server does with an answer: a row of only what was filled in. */
async function submitForm(
  { store, tables }: Built,
  name: string,
  rsvp: 'Yes' | 'No' | 'Maybe',
  people: number,
) {
  const { tableSubject, classSubject, columns, tags } = tables.guests;
  const row = await store.newResource({
    parent: tableSubject,
    isA: classSubject,
    propVals: {
      [core.properties.name]: name,
      [columns.RSVP]: [tags.RSVP[rsvp]],
      [columns['Number of people']]: people,
    },
  });
  await row.save();
}

describe('the Event starter', () => {
  it('is made without a warning, with the guests under the app', async () => {
    const { store, subjects, warnings } = shared;
    expect(warnings).toEqual([]);
    expect(
      (await store.getResource(subjects.guests)).get(core.properties.parent),
    ).toBe(subjects.checkin);
  });

  it('asks for one answer, each of them one a guest can give', async () => {
    const { store, subjects, tables } = shared;
    const { pages } = await buildFormDefinitionClientSide(store, subjects.rsvp);
    const fields = pages[0].blocks as Array<
      Extract<FormBlock, { kind: 'field' }>
    >;
    const rsvp = fields.find(f => f.mapsTo === tables.guests.columns.RSVP)!;
    expect(rsvp.type).toBe('radio');
    expect(rsvp.required).toBe(true);
    expect(rsvp.options.options?.map(o => o.label)).toEqual([
      'Yes',
      'No',
      'Maybe',
    ]);
    const people = fields.find(f => f.type === 'number')!;
    expect(people.options).toMatchObject({
      minimum: 1,
      maximum: 20,
      integer: true,
    });
    expect(fields[0].mapsTo).toBe(core.properties.name);
  });
});

describe('the Check-in app', () => {
  it.each([
    [
      'en',
      '2 of 7 people arrived',
      'Jonas MeijerNo answer yet',
      'Check in',
      'Search by name',
    ],
    [
      'nl',
      '2 van 7 personen binnen',
      'Jonas MeijerNog geen antwoord',
      'Inchecken',
      'Zoek op naam',
    ],
    // A language the app does not have: English rather than keys or nothing.
    [
      'sv',
      '2 of 7 people arrived',
      'Jonas MeijerNo answer yet',
      'Check in',
      'Search by name',
    ],
  ])('lists the guests in %s', async (locale, total, jonas, todo, search) => {
    const app = await open(shared, { locale });
    await app.ready;
    expect(counter(app)).toBe(total);
    expect(names(app)).toEqual([
      'Daan Visser',
      'Jonas Meijer',
      'Mila Jansen',
      'Noor Bakker',
      'Sam de Vries',
      'Zoë Smit',
    ]);
    expect(
      guest(app, 'Jonas')
        .querySelector('.ci-who')!
        .textContent!.replace(/ (?=N)/, ''),
    ).toBe(jonas);
    expect(guest(app, 'Jonas').querySelector('.ci-state')!.textContent).toBe(
      todo,
    );
    expect(app.root.querySelector('input')!.getAttribute('aria-label')).toBe(
      search,
    );
  });

  it('checks a guest in and undoes it', async () => {
    const built = await build();
    const app = await open(built);
    await app.ready;
    const { rowSubjects, columns } = built.tables.guests;
    const stored = async () =>
      (await built.store.getResource(rowSubjects[2])).get(
        columns['Checked in'],
      );

    guest(app, 'Zoë').focus();
    guest(app, 'Zoë').click();
    // At once, before the answer.
    expect(guest(app, 'Zoë').getAttribute('aria-pressed')).toBe('true');
    expect(counter(app)).toBe('6 of 7 people arrived');
    await vi.waitFor(() =>
      expect(guest(app, 'Zoë').getAttribute('aria-busy')).toBe('false'),
    );
    expect(await stored()).toBe(true);
    expect(document.activeElement).toBe(guest(app, 'Zoë'));

    guest(app, 'Zoë').click();
    await vi.waitFor(() =>
      expect(guest(app, 'Zoë').getAttribute('aria-busy')).toBe('false'),
    );
    expect(await stored()).toBe(false);
    expect(counter(app)).toBe('2 of 7 people arrived');
  });

  it('expects a guest who shows up after all', async () => {
    const app = await open(await build());
    await app.ready;
    guest(app, 'Daan').click();
    expect(counter(app)).toBe('3 of 8 people arrived');
  });

  it('finds names without accents, in any order', async () => {
    const app = await open(shared);
    await app.ready;
    type(app, 'zoe');
    expect(names(app)).toEqual(['Zoë Smit']);
    type(app, ' vries SAM ');
    expect(names(app)).toEqual(['Sam de Vries']);
    type(app, 'Piet');
    expect(names(app)).toEqual([]);
    expect(note(app)).toBe('No guest matches “Piet”.');
    // The counter is about everybody, not about what was found.
    expect(counter(app)).toBe('2 of 7 people arrived');
    type(app, '');
    expect(names(app)).toHaveLength(6);
  });

  it('shows an answer from the form', async () => {
    const built = await build();
    const app = await open(built);
    await app.ready;
    await submitForm(built, 'Bo Peters', 'Yes', 3);
    type(app, 'bo');
    const input = app.root.querySelector('input')!;
    input.focus();
    poll();
    await vi.waitFor(() => expect(names(app)).toEqual(['Bo Peters']));
    expect(guest(app, 'Bo').textContent).toContain('3 people');
    expect(counter(app)).toBe('2 of 10 people arrived');
    // Typing goes on.
    expect(document.activeElement).toBe(input);
  });

  it('says so when it may not write, and leaves the guest as they were', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = await open(shared, {
      locale: 'nl',
      before: op => {
        if (op === 'save') throw new Error('No write right');
      },
    });
    await app.ready;
    guest(app, 'Sam').click();
    const alert = app.root.querySelector('[role=alert]')!;
    await vi.waitFor(() =>
      expect(alert.textContent).toBe(
        'Sam de Vries is niet opgeslagen. Misschien mag je deze lijst alleen lezen.',
      ),
    );
    expect(guest(app, 'Sam').getAttribute('aria-pressed')).toBe('false');
    expect(counter(app)).toBe('2 van 7 personen binnen');
  });

  it('says that there are no guests, and that it is loading', async () => {
    let whileLoading: string | null = '';
    const app = await open(await build([]), {
      before: op => {
        if (op === 'query') whileLoading = document.body.textContent;
      },
    });
    await app.ready;
    expect(whileLoading).toContain('Loading the guests…');
    expect(note(app)).toBe(
      'There are no guests yet. Add them to the Guests table.',
    );
    expect(counter(app)).toBe('0 of 0 people arrived');
  });

  it('offers to try again when the list cannot be read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let offline = true;
    const app = await open(shared, {
      before: op => {
        if (offline && op === 'query') throw new Error('Offline');
      },
    });
    await app.ready;
    expect(app.root.textContent).toContain(
      'The guest list could not be loaded.',
    );
    offline = false;
    app.button('Try again').click();
    await vi.waitFor(() => expect(names(app)).toHaveLength(6));
  });

  it('counts past one page of guests, and a guest without a size as one', async () => {
    const app = await open(
      await build(
        Array.from({ length: 101 }, (_, i) => ({
          name: `Guest ${i}`,
          rsvp: 'yes',
        })),
      ),
    );
    await app.ready;
    expect(counter(app)).toBe('0 of 101 people arrived');
  }, 60_000);
});
