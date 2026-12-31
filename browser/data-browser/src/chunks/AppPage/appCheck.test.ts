// @wc-ignore-file
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AppCheck,
  checkEmptyAndFilled,
  verdictOfFailure,
  type AppVerdict,
  type FrameCheck,
} from './appCheck';
import { CHECK_NO_DATA_MESSAGE } from './checkBridge';

const known = {
  app: 'atomic:app',
  data: { table: 'atomic:table', rowClass: 'atomic:class', tables: {} },
  resources: {},
};

function newCheck() {
  let verdict: AppVerdict | undefined;
  const check = new AppCheck(known, v => (verdict ??= v));
  const posted: Record<string, unknown>[] = [];
  const session = { post: (m: never) => posted.push(m) } as never;
  const hear = (data: object) => check.handle(data as never, session);

  return {
    hear,
    posted,
    verdict: () => verdict,
    open: (children = 2) =>
      hear({ type: '__atomic_plugin_rendered', children }),
    press: (label: string) => hear({ type: '__atomic_check_pressing', label }),
    error: (message: string, stack?: string) =>
      hear({ type: '__atomic_plugin_error', message, stack }),
    done: (left = 0) => hear({ type: '__atomic_check_done', left }),
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('AppCheck', () => {
  it('says which button threw what, and what the app showed', () => {
    const check = newCheck();
    check.open();
    expect(check.posted).toEqual([{ type: '__atomic_check_use' }]);
    check.hear({ type: '__atomic_check_shows', text: 'Schaak\n\n  Opslaan' });
    check.press('Nieuw');
    check.press('Opslaan');
    check.error('rij is not a function', 'at save (app.js:9)');
    check.error('rij is not a function');
    check.done(3);

    expect(check.verdict()).toEqual({
      verdict: 'broken',
      message: 'Pressing "Opslaan" threw: rij is not a function',
      seen: [],
      stack: 'at save (app.js:9)',
      shows: 'Schaak Opslaan',
      pressed: 2,
      left: 3,
      unsure: [],
      said: [],
      hidden: [],
      disabled: [],
    });
  });

  it('names a few of the buttons that could not be pressed', () => {
    const check = newCheck();
    check.open();
    check.hear({
      type: '__atomic_check_done',
      left: 0,
      hidden: ['Bewaar partij'],
      disabled: ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7'],
    });

    expect(check.verdict()).toMatchObject({
      verdict: 'renders',
      hidden: ['"Bewaar partij"'],
      disabled: ['"a1"', '"a2"', '"a3"', '"a4"', '"a5"', '2 more'],
    });
  });

  it('says so when it cuts off what the app showed', () => {
    const check = newCheck();
    check.open();
    check.hear({ type: '__atomic_check_shows', text: 'x'.repeat(1300) });
    check.done();

    expect(check.verdict()).toMatchObject({
      shows: `${'x'.repeat(1200)}… (cut off here, 100 more characters)`,
    });
  });

  it('could not tell when the button wanted what the check does not have', () => {
    const check = newCheck();
    check.open();
    check.press('Kaart');
    check.hear({ __atomic: true, id: 1, op: 'proxyFetch' });
    expect(check.posted.at(-1)).toEqual({
      id: 1,
      error: CHECK_NO_DATA_MESSAGE,
    });
    check.error(CHECK_NO_DATA_MESSAGE);
    // A result of it: with an answer there would have been weather to read.
    check.error("Cannot read properties of undefined (reading 'weather')");
    check.done();

    expect(check.verdict()).toMatchObject({
      verdict: 'renders',
      unsure: [
        expect.stringContaining('Pressing "Kaart" threw'),
        expect.stringContaining("reading 'weather'"),
      ],
    });
  });

  it('still blames the app for a name that does not exist', () => {
    const check = newCheck();
    check.open();
    check.hear({ __atomic: true, id: 1, op: 'proxyFetch' });
    check.press('Kaart');
    check.error('tekenKaart is not defined');
    check.done();
    expect(check.verdict()).toMatchObject({
      verdict: 'broken',
      message: 'Pressing "Kaart" threw: tekenKaart is not defined',
    });
  });

  it('says that a query gives subjects, when they were used as resources', () => {
    const check = newCheck();
    check.open();
    check.press('Laden');
    check.error('session.get is not a function');
    check.hear({
      type: '__atomic_plugin_console',
      message: 'TypeError: row.save is not a function',
    });
    check.done();

    expect(check.verdict()).toMatchObject({
      verdict: 'broken',
      message: expect.stringMatching(
        /session\.get is not a function \(store\.query .*store\.getRows/,
      ),
      said: [expect.stringContaining('store.getMany(subjects)')],
    });
    expect(verdictOfFailure('win[0].get is not a function')).toMatchObject({
      message: expect.stringContaining('store.getRows'),
    });
  });

  it('blames the app for a handler in the HTML, whatever it asked before', () => {
    const check = newCheck();
    check.open();
    check.hear({ __atomic: true, id: 1, op: 'search', text: 'x' });
    check.error('onclick="add()" in HTML never runs: an app has no');
    check.done();

    expect(check.verdict()).toMatchObject({ verdict: 'broken' });
  });

  it('says that code cannot be made from text, whatever it asked before', () => {
    const check = newCheck();
    check.open();
    check.hear({ __atomic: true, id: 1, op: 'search', text: 'x' });
    check.press('=');
    check.error(
      "Evaluating a string as JavaScript violates the following Content Security Policy directive because 'unsafe-eval' is not an allowed source of script",
    );
    check.done();

    expect(check.verdict()).toMatchObject({
      verdict: 'broken',
      message: expect.stringContaining('eval and new Function do not work'),
    });
  });

  it('does not count what a browser only allows after a real click', () => {
    const check = newCheck();
    check.open();
    check.press('Volledig scherm');
    check.error('Fullscreen request denied');
    check.done();
    expect(check.verdict()?.verdict).toBe('renders');
  });

  it('passes on what the app told the person', () => {
    const check = newCheck();
    check.open();
    check.press('Opslaan');
    check.hear({ __atomic: true, id: 1, op: 'toast', text: 'Lukt niet' });
    check.done();
    expect(check.verdict()).toMatchObject({
      verdict: 'renders',
      said: ['Pressing "Opslaan" told the person: Lukt niet'],
    });
  });

  it('keeps what it knows when a button takes the app away', () => {
    const check = newCheck();
    check.open();
    check.press('Weg');
    vi.advanceTimersByTime(8000);
    expect(check.verdict()).toMatchObject({ verdict: 'renders', pressed: 1 });
  });

  it('says that an app drew nothing when it still has not after its requests', () => {
    const check = newCheck();
    check.open(0);
    check.hear({ type: '__atomic_check_shows', text: '', children: 0 });
    check.done();
    expect(check.verdict()).toMatchObject({ verdict: 'renders', children: 0 });
  });

  it('could not tell when the app never opened', () => {
    const check = newCheck();
    vi.advanceTimersByTime(8000);
    expect(check.verdict()?.verdict).toBe('unknown');
  });
});

describe('verdictOfFailure', () => {
  it('does not call an app broken for wanting data', () => {
    expect(verdictOfFailure(`Uncaught: ${CHECK_NO_DATA_MESSAGE}`).verdict).toBe(
      'unknown',
    );
    expect(verdictOfFailure('x.y is undefined', '', true).verdict).toBe(
      'unknown',
    );
  });

  it('reports a real error as broken', () => {
    expect(verdictOfFailure('x is not defined', 'at view')).toEqual({
      verdict: 'broken',
      message: 'x is not defined',
      stack: 'at view',
    });
  });
});

describe('an app with rows', () => {
  const withTable = {
    app: 'atomic:app',
    data: { table: 'atomic:table', rowClass: 'atomic:class' },
    resources: {
      'atomic:table': { 'https://atomicdata.dev/properties/name': 'Rondes' },
      'atomic:class': {},
    },
  };

  /** An app that reads its table, and throws `message` when it has rows. */
  const run = async (message: string | undefined, reads = true) => {
    let shown = 0;

    const show = (frame: FrameCheck) => {
      shown++;
      let rows = 0;
      const session = {
        post: ({ result }: { result?: unknown }) => {
          if (Array.isArray(result)) rows = result.length;
        },
      } as never;
      const say = (data: object) => frame.handle(data as never, session);
      // The check is there once it is shown.
      setTimeout(() => {
        if (reads) {
          say({ __atomic: true, id: 1, op: 'data' });
          say({
            __atomic: true,
            id: 2,
            op: 'query',
            property: 'https://atomicdata.dev/properties/parent',
            value: 'atomic:table',
          });
        }

        if (rows > 0 && message) return frame.failed(message);
        say({ type: '__atomic_plugin_rendered', children: 1 });
        say({ type: '__atomic_check_done', left: 0 });
      });
    };

    const checked = checkEmptyAndFilled(withTable, show);
    await vi.runAllTimersAsync();

    return { ...(await checked), shown };
  };

  it('is told what fails as soon as there are some, and passes', async () => {
    const { verdict } = await run(
      "Cannot read properties of undefined (reading 'Tafel')",
    );
    expect(verdict).toMatchObject({
      verdict: 'renders',
      withRows: expect.stringContaining("(reading 'Tafel')"),
    });
    expect((await run(undefined)).verdict).not.toHaveProperty('withRows');
  });

  it('is not blamed for a made-up value, nor opened twice for nothing', async () => {
    // `isAboutExample` in `checkAnswers.js`, which the server uses too.
    for (const message of [
      'Unexpected token \'E\', "Example 1" is not valid JSON',
      'Invalid time value',
      'date value is not finite in DateTimeFormat.format(): Date value is NaN',
      '"Example 1" is not allowed',
    ])
      expect((await run(message)).verdict, message).not.toHaveProperty(
        'withRows',
      );
    expect((await run('x', false)).shown).toBe(1);
  });
});
