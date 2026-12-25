// @vitest-environment jsdom
// @wc-ignore-file
import { beforeEach, expect, it, vi } from 'vitest';
import { driveCheck } from './checkDriver.js';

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
function use(): Promise<Said[]> {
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
  expect(said.at(-1)).toEqual({ type: '__atomic_check_done', left: 0 });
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
