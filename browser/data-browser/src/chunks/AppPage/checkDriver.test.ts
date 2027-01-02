// @vitest-environment jsdom
// @wc-ignore-file
import { beforeEach, expect, it, vi } from 'vitest';
import { driveCheck } from './checkDriver.js';

const clock = { skip: vi.fn(async (ms: number) => ms) };

type Said = { type: string; label?: string; left?: number };

beforeEach(() => {
  document.body.innerHTML = '';
  // jsdom lays nothing out, and has no innerText.
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(
    function (this: Element) {
      return (this.closest('[hidden]') ? [] : [{}]) as never;
    },
  );
  Object.defineProperty(HTMLElement.prototype, 'innerText', {
    configurable: true,
    get(this: HTMLElement) {
      return this.textContent;
    },
  });
});

/** Uses what is on the page, until it says it is done. */
function use(
  more: Partial<Parameters<typeof driveCheck>[0]> = {},
): Promise<Said[]> {
  return new Promise(resolve => {
    const said: Said[] = [];
    let hear: ((message: unknown) => void) | undefined;
    driveCheck({
      listen: listener => (hear = listener),
      post: message => {
        if ((message as Said).type === '__atomic_check_wait') {
          setTimeout(() => hear!({ type: '__atomic_check_waited' }));

          return;
        }

        said.push(message as Said);
        if ((message as Said).type === '__atomic_check_done') resolve(said);
      },
      isWaiting: () => false,
      clock,
      ...more,
    });
    hear!({ type: '__atomic_check_use' });
  });
}

const labels = (said: Said[]) => said.flatMap(each => each.label ?? []);

it('presses each button that can be pressed, once', async () => {
  document.body.innerHTML = `
    <button id="save">Opslaan</button><button disabled>Uit</button>
    <button hidden>Verborgen</button><div role="button">Rol</div>
    <button aria-label="Sluiten">x</button><button>Opslaan</button>`;
  const pressed = vi.fn();
  document.body.addEventListener('click', pressed);
  const said = await use();

  expect(labels(said).sort()).toEqual([
    'Opslaan',
    'Opslaan (2)',
    'Rol',
    'Sluiten',
  ]);
  expect(pressed).toHaveBeenCalledTimes(4);
  expect(said[0].type).toBe('__atomic_check_shows');
  expect(said.at(-1)).toEqual({
    type: '__atomic_check_done',
    left: 0,
    hidden: ['Verborgen'],
    disabled: ['Uit'],
    unsaved: [],
  });
});

it('does not name a button that came later, also after a redraw', async () => {
  document.body.innerHTML =
    '<button>Nieuw</button><button hidden>Bewaren</button><button disabled>Terug</button><button hidden>Nooit</button>';
  document.querySelector('button')!.addEventListener('click', () => {
    document.body.innerHTML =
      '<button>Bewaren</button><button>Terug</button><button hidden>Nooit</button>';
  });

  expect((await use()).at(-1)).toMatchObject({
    hidden: ['Nooit'],
    disabled: [],
  });
});

it('goes on in an app that draws itself again on every press', async () => {
  let draws = 0;

  const draw = () => {
    draws++;
    document.body.innerHTML =
      '<button>Plus</button><button>Min</button><button>Wissen</button>';
    document.body
      .querySelectorAll('button')
      .forEach(button => button.addEventListener('click', draw));
  };

  document.body.addEventListener('click', () => undefined);
  draw();

  expect(labels(await use())).toEqual(['Plus', 'Min', 'Wissen']);
  expect(draws).toBe(4);
});

it('presses what a button brings, and not what it takes away', async () => {
  document.body.innerHTML = '<button>Nieuw</button><button>Weg</button>';
  document.querySelector('button')!.addEventListener('click', () => {
    document.body.innerHTML = '<button>Bewaren</button>';
  });

  expect(labels(await use())).toEqual(['Nieuw', 'Bewaren']);
});

it('stops at twenty, and does not spend them on one kind of button', async () => {
  document.body.innerHTML =
    '<button class="square"></button>'.repeat(64) +
    '<button class="save">Opslaan</button>';
  const said = await use();

  expect(labels(said)).toHaveLength(20);
  expect(labels(said)).toContain('Opslaan');
  expect(said.at(-1)?.left).toBe(45);
});

/** Lets a driver take steps, and hears what came of each. */
function driver() {
  let hear: ((message: unknown) => void) | undefined;
  let answered: (value: Record<string, unknown>) => void;
  const others: Said[] = [];
  driveCheck({
    listen: listener => (hear = listener),
    post: message => {
      const { type } = message as Said;
      if (type === '__atomic_check_wait')
        setTimeout(() => hear!({ type: '__atomic_check_waited' }));
      else if (type === '__atomic_check_stepped') answered(message as never);
      else others.push(message as Said);
    },
    isWaiting: () => false,
    clock,
  });

  return {
    others,
    take: (step: object) =>
      new Promise<Record<string, unknown>>(resolve => {
        answered = resolve;
        hear!({ type: '__atomic_check_step', step });
      }),
  };
}

it('does not press what deletes something for its name', async () => {
  document.body.innerHTML = '<button>Bram verwijderen</button>';
  const pressed = vi.fn();
  document.body.addEventListener('click', pressed);

  const { take } = driver();

  expect((await take({ press: 'Bram' })).problem).toContain(
    'What can be pressed: "Bram verwijderen"',
  );
  expect(pressed).not.toHaveBeenCalled();
  expect((await take({ press: 'verwijderen' })).problem).toBeUndefined();
  expect(pressed).toHaveBeenCalledOnce();
});

it('presses by label, also what is no button, and the second one of a name', async () => {
  document.body.innerHTML = `<button>Opslaan</button><button>Opslaan</button>
    <button disabled>Uit</button><div><span>Tafel 1</span></div><p>Kies Tafel 1 uit de lijst</p>`;
  const clicked: string[] = [];
  document.body.onclick = e =>
    clicked.push(
      `${(e.target as Element).tagName}${[...document.body.children].indexOf(e.target as Element)}`,
    );
  const { take } = driver();

  expect(await take({ press: 'opslaan' })).toMatchObject({
    note: 'the first of 2 with this label; "opslaan (2)" is the second',
  });
  expect((await take({ press: 'Opslaan (2)' })).problem).toBeUndefined();
  expect((await take({ press: 'Tafel 1' })).problem).toBeUndefined();
  expect(clicked).toEqual(['BUTTON0', 'BUTTON1', 'SPAN-1']);

  expect(await take({ press: 'Uit' })).toMatchObject({
    problem: '"Uit" is there, but it is disabled',
    unsure: false,
  });
  expect(await take({ press: 'Bewaren' })).toMatchObject({
    problem:
      'there is nothing called "Bewaren". What can be pressed: "Opslaan" (2x)',
    unsure: false,
  });
  document.body.onclick = null;
});

it('waits a moment for a button or a field that is not there yet', async () => {
  document.body.innerHTML = '<button disabled>Opslaan</button>';
  const button = document.querySelector('button')!;
  const saved = vi.fn();
  button.onclick = saved;
  const { take } = driver();

  setTimeout(() => (button.disabled = false), 200);
  expect((await take({ press: 'Opslaan' })).problem).toBeUndefined();
  expect(saved).toHaveBeenCalledOnce();

  setTimeout(() => document.body.append(document.createElement('input')), 200);
  expect((await take({ type: 'Oma' })).problem).toBeUndefined();
  expect(document.querySelector('input')!.value).toBe('Oma');

  const began = Date.now();
  expect((await take({ press: 'Weg' })).problem).toContain('nothing called');
  expect(Date.now() - began).toBeLessThan(2500);
});

it('cannot tell when what it looks for may be drawn on a canvas', async () => {
  document.body.innerHTML = '<canvas></canvas>';

  expect(await driver().take({ press: 'e4' })).toMatchObject({ unsure: true });
});

it('types into a field by its label, placeholder or the text before it', async () => {
  document.body.innerHTML = `<label>Naam <input id="a"></label>
    <input placeholder="Bedrag" type="number"><div><span>Soort</span><select><option>Eten</option><option value="d">Drinken</option></select></div>
    <label><input type="checkbox" id="c"> Betaald</label>`;
  const heard: string[] = [];
  for (const type of ['input', 'change'])
    document.body.addEventListener(type, e =>
      heard.push(`${type} ${(e.target as HTMLInputElement).value}`),
    );
  const { take } = driver();
  await take({ type: 'Oma', into: 'Naam' });
  expect(heard).toEqual(['input O', 'input Oma', 'change Oma']);
  await take({ type: '12.5', into: 'Bedrag' });
  await take({ type: 'drinken', into: 'Soort' });
  const went = await take({ press: 'Betaald' });

  expect(went.inFields).toBe('Oma\n12.5\nd');
  expect(document.querySelector<HTMLInputElement>('#c')!.checked).toBe(true);
  expect((await take({ type: 'veel', into: 'Bedrag' })).problem).toContain(
    'does not take "veel"',
  );
  expect((await take({ type: 'x', into: 'Soort' })).problem).toContain(
    'It has "Eten", "Drinken"',
  );
  expect((await take({ type: 'x', into: 'Datum' })).problem).toEqual(
    expect.stringContaining(
      'there is no field "Datum". The fields: "Naam", "Bedrag", "Soort", "Betaald". Does a button open the form it is in? Press that first. The buttons:',
    ),
  );
});

it('sends keys to the field that was typed in, or to the page', async () => {
  document.body.innerHTML = '<input aria-label="Antwoord"><button>x</button>';
  const heard: string[] = [];

  const hear = (e: KeyboardEvent) =>
    heard.push(`${(e.target as Element).tagName} ${e.key} ${e.code}`);

  document.addEventListener('keydown', hear);
  const { take } = driver();
  await take({ key: 'ArrowLeft' });
  await take({ type: '42' });
  await take({ key: 'enter' });
  document.removeEventListener('keydown', hear);

  expect(heard).toEqual(['BODY ArrowLeft ArrowLeft', 'INPUT Enter Enter']);
  expect(await take({ key: 'Ctrl+Z' })).toMatchObject({ unsure: true });
});

it('hears of what is shown outside the page', async () => {
  document.body.innerHTML = '<button>Naam</button>';

  document.querySelector('button')!.onclick = () => {
    alert('Hallo');
    prompt('Wie?');
  };

  const { take, others } = driver();
  await take({ press: 'Naam' });

  expect(others).toEqual([
    { type: '__atomic_check_told', text: 'Hallo' },
    { type: '__atomic_check_dismissed', what: 'prompt("Wie?")' },
  ]);
});

it('lets time pass, and says when not all of it did', async () => {
  const { take } = driver();
  expect(await take({ wait: 90 })).toMatchObject({ note: undefined });
  expect(clock.skip).toHaveBeenLastCalledWith(90_000, expect.anything());

  clock.skip.mockResolvedValueOnce(20_000);
  expect((await take({ wait: 60 })).note).toContain('only 20 seconds');
  expect((await take({ wait: 9000 })).note).toContain('only 3600 seconds');
});

it('reports handlers in the HTML, which never run in an app, once each', async () => {
  document.body.innerHTML =
    '<button onclick="addGuest()">Gast</button><button onclick="addGuest()">Nog een</button>';
  // As in an app, where the browser refuses it.
  document.querySelector('button')!.onclick = null;
  const { take, others } = driver();

  expect(await take({ press: 'Gast' })).toMatchObject({
    note: 'but its onclick="…" in the HTML never runs',
  });
  await take({});
  expect(others).toEqual([
    {
      type: '__atomic_plugin_error',
      message: expect.stringMatching(
        /^onclick="addGuest\(\)" in HTML never runs.*element\.onclick = fn/,
      ),
    },
  ]);
});

it('also when nobody pressed them', async () => {
  document.body.innerHTML = '<select onchange="draw()"></select>';

  expect(await use()).toContainEqual({
    type: '__atomic_plugin_error',
    message: expect.stringContaining('onchange="draw()" in HTML never runs'),
  });
});

const BARE =
  '<style>.card { color: red } @media print { .row { color: blue } }</style>';

it('says that no style for a class did anything', async () => {
  document.body.innerHTML = `${BARE}<div>Kaart</div><button>Meer</button>`;

  expect((await use()).at(-1)).toMatchObject({
    style: {
      message: expect.stringMatching(
        /the classes "\.card", "\.row", but no element/,
      ),
    },
  });
});

it('says nothing about styles when one of the classes was there at any time', async () => {
  for (const html of [
    '<div class="row">Kaart</div>',
    '<button>Meer</button>',
  ]) {
    document.body.innerHTML = `${BARE}${html}`;
    // As a message that shows for a moment.
    document.querySelector('button')?.addEventListener('click', event => {
      (event.target as Element).className = 'card';
    });
    expect((await use()).at(-1)).toMatchObject({ style: undefined });
  }

  document.body.innerHTML =
    '<style id="__atomic_theme">.atomic-button { color: red }</style><style>button { color: red }</style><p>Kaal</p>';
  expect((await use()).at(-1)).toMatchObject({ style: undefined });
});

it('says that an attribute className gives no class', async () => {
  document.body.innerHTML = `${BARE}<div class="row"></div><p>Kaart</p>`;
  document.querySelector('p')!.setAttribute('className', 'card');

  expect((await use()).at(-1)).toMatchObject({
    style: { message: expect.stringContaining('setAttribute("class", "…")') },
  });
});

/** The rules of a board, all inside one class. */
const BOARD = ['.board', '.square', '.square.dark', 'h1', '.side > p', '.moves']
  .map(each => `.chess ${each} { color: red }`)
  .join('\n');
const CHESS =
  '<h1>Schaken</h1><div class="board"><i class="square dark"></i></div><div class="side"><p>Wit</p><p class="moves"></p></div>';

const styleOf = async (html: string) => {
  document.body.innerHTML = html;

  return ((await use()).at(-1) as { style?: { certain?: boolean } }).style;
};

it('names the class around everything that no element has', async () => {
  expect(await styleOf(`<style>${BOARD}</style>${CHESS}`)).toEqual({
    message: expect.stringMatching(
      /^6 of the 6 style rules with a class need "\.chess" .*root\.className = 'atomic-ui chess'/,
    ),
    certain: true,
  });
  // Some of it does something.
  expect(
    await styleOf(
      `<style>${BOARD} .moves { color: blue } @media (min-width: 9px) { .chess .board { color: blue } }</style>${CHESS}`,
    ),
  ).toMatchObject({ certain: false });
});

it('says nothing about rules for what is not there yet', async () => {
  for (const css of [
    // The class is there.
    BOARD.replaceAll('.chess ', 'body '),
    // States, and a dark look next to a light one.
    `.board {} .square {} .side {} .square.selected {} .square.won {} .board.over .square {} .check:hover {} .toast {}`,
    `${BOARD.replaceAll('.chess ', '')} ${BOARD.replaceAll('.chess ', '.night ')}`,
    // Too few to tell.
    '.chess .board {} .chess .side {} .chess .square {}',
  ])
    expect(await styleOf(`<style>${css}</style>${CHESS}`)).toBeUndefined();

  // Another screen, that nothing on this one is a part of.
  expect(
    await styleOf(
      `<style>${BOARD} .menu {}</style><h2 class="menu">Menu</h2><p>Kies</p>`,
    ),
  ).toBeUndefined();
});

it('gives the id that a person saw', async () => {
  document.body.innerHTML = '<p>Soep</p><button>Meer</button>';

  document.querySelector('button')!.onclick = () => {
    document.querySelector('p')!.textContent = 'Soort: atomic:2PsvctAbC';
  };

  expect((await use()).at(-1)).toMatchObject({
    // jsdom puts no line between the two.
    id: expect.stringMatching(/^atomic:2PsvctAbC/),
  });
});

it('names what was set some presses ago and not saved', async () => {
  document.body.innerHTML = '<button>Als basis</button><button>Meer</button>';
  const changed = new Set<string>();
  let staged: (c: Set<string>, property: string, title: string) => void;
  document.querySelector('button')!.addEventListener('click', () => {
    changed.add('atomic:base');
    staged(changed, 'atomic:base', 'Soep');
  });

  const onStaged = (listener: typeof staged) => (staged = listener);
  const what = '"Basis" of "Soep"';
  const nameOf = () => 'Basis';

  expect((await use({ onStaged, nameOf })).at(-1)).toMatchObject({
    unsaved: [{ what, past: true }],
  });

  // Saved after all: nothing waits any more.
  changed.clear();
  document.querySelector('button')!.addEventListener('click', () => {
    changed.clear();
  });
  expect((await use({ onStaged, nameOf })).at(-1)).toMatchObject({
    unsaved: [],
  });
});

it('says which variables the theme does not have', async () => {
  document.body.innerHTML = `
    <style id="__atomic_theme">:root { --t-color-text: #000; --t-radius: 4px }</style>
    <style>p { --mine: 1px; color: var(--t-color-text); margin: var(--mine); background: var(--t-bg-1) }</style>
    <p style="color: var(--t-text); fill: var(--t-line, red)">Trend</p>`;
  const { style } = (await use()).at(-1) as unknown as {
    style: { message: string };
  };

  expect(style.message).toBe(
    'The theme has no --t-bg-1, --t-text, so what uses that has no colour or size. Its colours: "--t-color-text"',
  );
});

it('finds an id that a style shows in capitals', async () => {
  document.body.innerHTML = '<h2>ATOMIC:KNAE123456</h2>';

  expect((await use()).at(-1)).toMatchObject({ id: 'ATOMIC:KNAE123456' });
});

it('draws on the canvas, not on a button that has the word in it', async () => {
  document.body.innerHTML =
    '<button>Nieuw wit canvas, wis alles</button><canvas></canvas>';
  const clicked = vi.fn();
  const drawn = vi.fn();
  document.querySelector('button')!.onpointerdown = clicked;
  document.querySelector('canvas')!.onpointerdown = drawn;

  expect((await driver().take({ drag: 'canvas' })).problem).toBeUndefined();
  expect(drawn).toHaveBeenCalledOnce();
  expect(clicked).not.toHaveBeenCalled();
});
