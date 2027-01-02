// @wc-ignore-file
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { viewSession } from '@helpers/extensions/viewSession';
import type { FrameCheck } from './appCheck';
import { AppTry, savedIn, type TryStep } from './appTry';

const P = 'https://atomicdata.dev/properties/';
const known = {
  app: 'atomic:app',
  data: {
    table: 'atomic:games',
    rowClass: 'atomic:game',
    tables: { moves: { table: 'atomic:moves', rowClass: 'atomic:move' } },
  },
  resources: {
    'atomic:games': {
      [`${P}name`]: 'Partijen',
      [`${P}classtype`]: 'atomic:game',
    },
    'atomic:moves': {
      [`${P}name`]: 'Zetten',
      [`${P}classtype`]: 'atomic:move',
    },
    'atomic:result': { [`${P}shortname`]: 'uitslag' },
    'atomic:draw': { [`${P}name`]: '½-½' },
  },
};

type Answer = Record<string, unknown> | undefined;

/** An app that answers each step with what `app` says it shows. */
function trying(
  steps: TryStep[],
  app: (step: TryStep, say: (data: object) => void) => Answer,
  open: (say: (data: object) => void, times: number) => void = say =>
    say({ type: '__atomic_plugin_rendered', children: 1 }),
  signal?: AbortSignal,
) {
  const frames: FrameCheck[] = [];
  /** All that the host said, as the frame gets it. */
  const heard: Record<string, unknown>[] = [];
  const run = new AppTry(known, steps, frame => {
    frames.push(frame);

    const session = {
      post: (message: { type?: string; step?: TryStep }) => {
        heard.push(message);
        if (message.type !== '__atomic_check_step') return;
        const answer = app(message.step!, say);
        if (answer)
          say({
            type: '__atomic_check_stepped',
            text: '',
            inFields: '',
            inLabels: '',
            canvas: false,
            ...answer,
          });
      },
    };

    // As the frame of an app does it (`AppFrame`).
    const say = (data: object) =>
      frame.handle(
        data as never,
        ('__atomic' in data
          ? viewSession(session as never, 1)
          : session) as never,
      );
    open(say, frames.length);
  }).run(signal);

  return { run, frames, heard };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('AppTry', () => {
  it('takes the steps in order and opens the app again on what it saved', async () => {
    const { run, frames } = trying(
      [
        { type: 'Oma', into: 'Naam' },
        { see: 'oma', press: 'Opslaan' },
        { reopen: true },
        { see: 'Oma' },
      ],
      (step, say) => {
        if (step.press)
          say({
            __atomic: true,
            id: 1,
            op: 'create',
            parent: 'atomic:games',
            propVals: { [`${P}name`]: 'Oma' },
          });

        return { text: 'Bewaard:\n Oma' };
      },
    );

    expect(await run).toEqual({
      tried: 'ok',
      steps: [
        '1. type "Oma" into "Naam": done',
        '2. press "Opslaan": done',
        '3. see "oma": there',
        '4. reopen: done',
        '5. see "Oma": there',
      ],
      shows: 'Bewaard: Oma',
      saved: {
        Partijen: { rows: 1, values: [{ name: 'Oma' }] },
        Zetten: 'no rows',
      },
      seen: [
        { table: 'Partijen', did: ['add'] },
        { table: 'Zetten', did: [] },
      ],
      note: expect.stringContaining('there is nothing to clean up'),
    });
    expect(frames).toHaveLength(2);
  });

  it('types the `text` that a model gives next to the type of a field', async () => {
    const typed: unknown[] = [];
    const { run } = trying(
      [
        { into: 'Naam', text: 'Oma', type: 'text' },
        { into: 'Kamer', text: 'Hal' },
        { type: 'text', into: 'Naam' },
      ],
      step => {
        if (step.type) typed.push(step.type);

        return {};
      },
    );

    expect((await run).steps[0]).toBe('1. type "Oma" into "Naam": done');
    expect(typed).toEqual(['Oma', 'Hal', 'text']);
  });

  it('notes what was set and not saved, but not what was just set', async () => {
    const unsaved = [{ what: '"Basis" of "Soep"', past: false }];
    const steps = [{ press: 'Als basis' }];
    const { run } = trying(steps, () => ({ unsaved }));
    expect((await run).notSaved).toBeUndefined();

    const again = trying([...steps, { reopen: true }], step => ({
      unsaved: step.press ? unsaved : [],
    }));
    expect(await again.run).toMatchObject({
      tried: 'ok',
      notSaved: expect.stringContaining('"Basis" of "Soep"'),
    });
  });

  it('says what is there instead of a text, and goes on', async () => {
    const { run } = trying([{ see: '42' }, { press: 'Verder' }], () => ({
      text: 'Score 0',
    }));
    await vi.advanceTimersByTimeAsync(5000);

    expect(await run).toMatchObject({
      tried: 'failed',
      steps: [
        '1. see "42": NOT there. The app shows: Score 0',
        '2. press "Verder": done',
      ],
      next: expect.stringMatching(/Change the step.*tell the user/),
    });
  });

  it('waits for a text that takes a moment, and hears what the app tells', async () => {
    let looks = 0;
    const { run } = trying(
      [{ see: 'Klaar' }, { see: 'Opgeslagen' }],
      (_, say) => {
        if (++looks === 3)
          say({ __atomic: true, id: 1, op: 'toast', text: 'Opgeslagen!' });

        return { text: looks > 3 ? 'Klaar' : 'Bezig' };
      },
    );
    await vi.advanceTimersByTimeAsync(1500);

    expect((await run).steps).toEqual([
      '1. see "Klaar": there',
      '   the app told the person: Opgeslagen!',
      '2. see "Opgeslagen": there, in a message to the person',
    ]);
  });

  it('tells an app that subscribed of a change, also after opening again', async () => {
    const { run, heard } = trying(
      [{ press: 'Bewaar' }, { reopen: true }, { press: 'Bewaar' }, { wait: 1 }],
      (step, say) => {
        if (step.press)
          say({ __atomic: true, id: 2, op: 'create', parent: 'atomic:games' });

        return {};
      },
      say => {
        say({
          __atomic: true,
          id: 1,
          op: 'subscribe',
          subject: 'atomic:games',
        });
        say({ type: '__atomic_plugin_rendered', children: 1 });
      },
    );
    await run;
    await vi.runAllTimersAsync();

    expect(heard.filter(({ subject }) => subject === 'atomic:games')).toEqual(
      Array(2).fill({
        type: 'atomic.view.change',
        version: 1,
        subject: 'atomic:games',
      }),
    );
  });

  it('does not take an old message for what the app shows after it', async () => {
    const { run } = trying(
      [{ press: 'Bewaar' }, { reopen: true }, { see: 'Oma' }],
      (step, say) => {
        if (step.press)
          say({ __atomic: true, id: 1, op: 'toast', text: 'Oma bewaard' });

        return { text: 'Geen gasten' };
      },
    );
    await vi.advanceTimersByTimeAsync(5000);

    expect(await run).toMatchObject({
      tried: 'failed',
      steps: expect.arrayContaining([
        '3. see "Oma": NOT there. The app shows: Geen gasten',
      ]),
    });
  });

  it.each([
    [{ see: '12 graden' }, { text: 'Laden' }],
    [{ press: 'Details' }, { problem: 'there is nothing called "Details"' }],
  ])(
    'does not blame the app when the check had no answer for it (%o)',
    async (step, answer) => {
      const { run } = trying([step], (taken, say) => {
        if (!Object.keys(taken).length)
          say({ __atomic: true, id: 1, op: 'proxyFetch' });

        return answer;
      });
      await vi.advanceTimersByTimeAsync(5000);

      expect(await run).toMatchObject({ tried: 'unknown' });
    },
  );

  it('stops when the app does not answer while it looks for a text', async () => {
    let asked = 0;
    const { run } = trying([{ see: 'Klaar' }, { press: 'Verder' }], () =>
      ++asked === 1 ? { text: 'Bezig' } : undefined,
    );
    await vi.advanceTimersByTimeAsync(9000);

    expect(await run).toMatchObject({
      tried: 'unknown',
      steps: [
        '1. see "Klaar": could not tell, the app did not answer for 8 seconds',
        'Stopped here: 1 more not tried.',
      ],
      shows: 'Bezig',
    });
    expect(asked).toBe(2);
  });

  it('stops after two minutes, or when the person does', async () => {
    const steps = Array.from({ length: 40 }, () => ({ see: 'Klaar' }));
    const app = () => ({ text: 'Bezig' });
    const long = trying(steps, app);
    await vi.advanceTimersByTimeAsync(121_000);
    const { steps: taken } = await long.run;
    expect(taken.at(-2)).toContain('stopped, as it may take 2 minutes');
    expect(taken.at(-1)).toMatch(/^Stopped here: \d+ more not tried/);

    const person = new AbortController();
    const stopped = trying(steps, app, undefined, person.signal);
    await vi.advanceTimersByTimeAsync(1000);
    person.abort();
    await vi.advanceTimersByTimeAsync(300);
    expect((await stopped.run).steps).toHaveLength(2);

    const { run, frames } = trying(steps, app, undefined, person.signal);
    await run;
    expect(frames).toEqual([]);
  });

  it('says once what the app logs at every step, and not without end', async () => {
    const steps = Array.from({ length: 40 }, () => ({ press: 'Verder' }));
    const same = trying(steps, (_, say) => {
      say({ type: '__atomic_plugin_console', message: 'traag' });

      return {};
    });
    expect((await same.run).steps).toHaveLength(41);

    let n = 0;
    const other = trying(steps, (_, say) => {
      say({
        type: '__atomic_plugin_console',
        message: `${++n} ${'traag '.repeat(200)}`,
      });

      return {};
    });
    const report = await other.run;
    expect(report.steps.join('\n').length).toBeLessThan(9000);
    expect(report.steps.join('\n')).toContain('left out from here on');
    expect(report.steps.at(-1)).toBe('40. press "Verder": done');
  });

  it('stops at what cannot be done, and says what the app threw', async () => {
    const { run } = trying(
      [{ press: 'Start' }, { press: 'Opslaan' }, { see: 'x' }],
      (step, say) => {
        if (step.press === 'Start')
          say({
            type: '__atomic_plugin_error',
            message: 'rij is null',
            stack: 'at save (app:9:3)',
          });

        return step.press === 'Opslaan'
          ? { problem: 'there is nothing called "Opslaan"', unsure: false }
          : { text: 'x' };
      },
    );

    expect(await run).toMatchObject({
      tried: 'failed',
      steps: [
        '1. press "Start": done',
        '   the app THREW: rij is null (app:9:3)',
        '2. press "Opslaan": not done, there is nothing called "Opslaan"',
        'Stopped here: 1 more not tried.',
      ],
    });
  });

  it('says what went wrong right after opening', async () => {
    const { run } = trying([{ press: 'Gast' }], (step, say) => {
      if (!step.press)
        say({
          type: '__atomic_plugin_error',
          message: 'onclick="add()" in HTML never runs: use element.onclick',
        });

      return {};
    });

    expect(await run).toMatchObject({
      tried: 'failed',
      steps: [
        '   the app THREW: onclick="add()" in HTML never runs: use element.onclick',
        '1. press "Gast": done',
      ],
    });
  });

  it('says what it answered to a question of the app', async () => {
    const { run } = trying([{ press: 'Wis' }], (_, say) => {
      say({ __atomic: true, id: 1, op: 'confirm', title: 'Alles wissen?' });

      return {};
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect((await run).steps).toContain(
      '   the app asked "Alles wissen?" with store.ui.confirm, and this check answered yes. A person sees that question',
    );
  });

  it('does not hold against the app what the check cannot do or see', async () => {
    const drawn = trying([{ see: 'Score' }], () => ({ canvas: true }));
    await vi.advanceTimersByTimeAsync(5000);
    expect(await drawn.run).toMatchObject({ tried: 'unknown' });

    const silent = trying([{ press: 'a' }], step =>
      step.press ? undefined : {},
    );
    await vi.advanceTimersByTimeAsync(9000);
    expect(await silent.run).toMatchObject({
      tried: 'unknown',
      steps: ['1. press "a": not done, the app did not answer for 8 seconds'],
    });

    const asks = trying([{ press: 'Kies' }], (_, say) => {
      say({ type: '__atomic_check_dismissed', what: 'prompt("Wie?")' });

      return {};
    });
    expect(await asks.run).toMatchObject({ tried: 'unknown' });
  });

  it('says when the app does not open, the first time or again', async () => {
    const broken = (say: (data: object) => void) =>
      say({ type: '__atomic_plugin_error', message: 'x is not defined' });

    expect(await trying([{ press: 'a' }], () => ({}), broken).run).toEqual({
      tried: 'failed',
      steps: [],
      error: 'The app does not open: x is not defined',
    });
    expect(
      await trying(
        [{ reopen: true }],
        () => ({}),
        (say, times) =>
          times > 1
            ? broken(say)
            : say({ type: '__atomic_plugin_rendered', children: 1 }),
      ).run,
    ).toMatchObject({
      tried: 'failed',
      steps: ['1. reopen: the app does not open again: x is not defined'],
    });
  });

  it('takes the first forty steps, and says how many are left', async () => {
    const steps = Array.from({ length: 44 }, () => ({
      type: '6',
      key: 'Enter',
    }));
    const { run } = trying(steps, () => ({ text: 'Vraag 21: 7 × 8' }));
    const report = await run;

    expect(report).toMatchObject({
      tried: 'unknown',
      shows: 'Vraag 21: 7 × 8',
      couldNotTell: ['What the steps after 40 do.', expect.anything()],
    });
    expect(report.steps).toHaveLength(81);
    expect(report.steps.at(-1)).toBe(
      'Stopped here: 40 steps is the most in one try. 4 more not tried.',
    );
  });

  it('shows the app at the step where it stopped, also without an answer', async () => {
    const stopped = trying([{ type: '6' }, { press: 'Volgende' }], step =>
      step.press
        ? { problem: 'there is nothing called', text: 'Vraag 1: 7 × 8' }
        : { text: '' },
    );
    expect(await stopped.run).toMatchObject({ shows: 'Vraag 1: 7 × 8' });

    const silent = trying([{ type: '6' }, { press: 'Volgende' }], step =>
      step.press ? undefined : { text: 'Vraag 1: 7 × 8' },
    );
    await vi.advanceTimersByTimeAsync(9000);
    expect(await silent.run).toMatchObject({ shows: 'Vraag 1: 7 × 8' });
  });

  it('counts its openings, and waits before it looks', async () => {
    const taken: TryStep[] = [];
    const { run, frames } = trying(
      [{ see: 'Rust', wait: 30 }, { reopen: true }],
      step => {
        taken.push(step);

        return { text: 'Rust' };
      },
    );

    expect((await run).steps[0]).toBe('1. wait "30": done');
    expect(taken).toContainEqual({ wait: 30 });
    expect(frames.map(each => each.opening)).toEqual([1, 2]);
  });

  it('names a step that does not say what to do, before it takes any', async () => {
    const wrong = [{ press: 'Save' }, { into: 'Name' }] as const;
    expect(await trying([...wrong], () => ({})).run).toMatchObject({
      tried: 'unknown',
      steps: [],
      error: expect.stringContaining(
        'Step 2, {"into":"Name"}, does not say what to do: that is `press`',
      ),
    });
    expect(await trying([{}], () => ({})).run).toMatchObject({
      error: expect.stringContaining('There are no steps'),
    });
  });

  it('takes other names for a step, and skips one with nothing in it', async () => {
    const asked: object[] = [];
    const steps = [
      { click: 'New' },
      { select: 'Soup', into: 'Kind' },
      { type: 'text', text: 'Oma' },
      { type: 'select', into: 'Kind', value: 'Fish' },
      { type: 'select', into: 'Search' },
      { select: { label: 'Kind', value: 'Rice' } },
      { type: 'select', into: 'Kind', to: 'Nuts' },
      { reopen: false },
      { reload: true },
      { text: 'Oma' },
    ] as TryStep[];
    const report = await trying(steps, step => {
      asked.push(step);

      return { text: 'Oma' };
    }).run;

    expect(report.tried).toBe('ok');
    expect(asked).toEqual(
      expect.arrayContaining([
        { press: 'New' },
        { type: 'Soup', into: 'Kind' },
        { type: 'Oma' },
        { type: 'Fish', into: 'Kind' },
        { type: 'select', into: 'Search' },
        { type: 'Rice', into: 'Kind' },
        { type: 'Nuts', into: 'Kind' },
      ]),
    );
    expect(report.steps.slice(7)).toEqual([
      '8. nothing: it says nothing to do, so it was skipped',
      '9. reopen: done',
      '10. see "Oma": there',
    ]);
  });

  it.each([
    ['.app { color: red; }\nbutton:hover { border: 0 } Save', 'failed'],
    ['Use { name: value } or {a: 1} in a template', 'ok'],
  ])('says when it shows its stylesheet as text: %s', async (text, tried) => {
    const report = await trying([{ press: 'Save' }], () => ({ text })).run;

    expect(report.tried).toBe(tried);
    expect('showsStyles' in report).toBe(tried === 'failed');
  });
});

it('shows the last rows by the names of columns, options and other rows', () => {
  const row = (parent: string, values: object) => ({
    [`${P}parent`]: parent,
    [`${P}createdAt`]: 1,
    ...values,
  });
  const made = Object.fromEntries([
    [
      'atomic:g',
      row('atomic:games', {
        [`${P}name`]: 'Finale',
        'atomic:result': ['atomic:draw'],
      }),
    ],
    ...[1, 2, 3, 4, 5].map(n => [
      `atomic:m${n}`,
      row('atomic:moves', { 'atomic:result': n === 5 ? 'atomic:g' : n }),
    ]),
    ['atomic:x', row('atomic:app', {})],
  ]);

  expect(savedIn(known, made)).toEqual({
    Partijen: { rows: 1, values: [{ name: 'Finale', uitslag: '½-½' }] },
    Zetten: {
      rows: 5,
      'last 4': [2, 3, 4, 'Finale'].map(uitslag => ({ uitslag })),
    },
    'not in one of its tables': '1 resources',
  });
});

it('shows which rows of a table that was there the app wrote', () => {
  const outside = [
    { table: 'atomic:games', rowClass: 'atomic:game', writable: false },
  ];
  const row = { [`${P}parent`]: 'atomic:games', [`${P}name`]: 'Finale' };

  expect(
    savedIn({ app: 'atomic:app', resources: known.resources, outside }, {}),
  ).toEqual({});
  expect(
    savedIn(
      { app: 'atomic:app', resources: known.resources, outside },
      { 'atomic:row': row },
    ),
  ).toEqual({ Partijen: { rows: 1, values: [{ name: 'Finale' }] } });
});

describe('an app that saves nothing', () => {
  const played = [{ press: 'Klaar' }, { reopen: true }, { see: '8/10' }];

  /** Looks for its table as it opens, as an app that keeps something does. */
  const usesTable = (say: (data: object) => void) => {
    say({ __atomic: true, id: 1, op: 'data' });
    say({ type: '__atomic_plugin_rendered', children: 1 });
  };

  const report = async (
    steps: TryStep[],
    onPress: object | undefined,
    open: Parameters<typeof trying>[2] = usesTable,
  ) => {
    const { run } = trying(
      steps,
      (step, say) => {
        if (step.press && onPress) say(onPress);

        return { text: 'Geschiedenis (0)' };
      },
      open,
    );
    await vi.runAllTimersAsync();

    return run;
  };

  it('hears so when a text is missing', async () => {
    const { tried, savedNothing } = await report(played, undefined);
    expect(tried).toBe('failed');
    expect(savedNothing).toMatch(
      /^The app saved nothing during this test: no create, set or delete was called\./,
    );
  });

  it('hears nothing of it when it did, or when it need not', async () => {
    const saves = {
      __atomic: true,
      id: 2,
      op: 'create',
      isA: [],
      propVals: {},
    };
    expect(await report(played, saves)).not.toHaveProperty('savedNothing');
    // It has no table to keep anything in.
    expect(
      await report(played, undefined, say =>
        say({ type: '__atomic_plugin_rendered', children: 1 }),
      ),
    ).not.toHaveProperty('savedNothing');
    // Nothing was done yet: it may look for what it did in an earlier try.
    expect(await report([{ see: '8/10' }], undefined)).toMatchObject({
      startsEmpty: expect.stringContaining('what an earlier one saved is gone'),
    });
    expect(await report(played, saves)).not.toHaveProperty('startsEmpty');
    // Nothing was done yet, and then: all is there.
    expect(await report([{ see: '8/10' }], undefined)).not.toHaveProperty(
      'savedNothing',
    );
    expect(
      await report([{ press: 'Klaar' }, { see: '(0)' }], undefined),
    ).not.toHaveProperty('savedNothing');
  });
});
