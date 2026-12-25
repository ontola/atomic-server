// @vitest-environment jsdom
import { fireEvent } from '@testing-library/dom';
import { expect, it, vi } from 'vitest';
import html from '../launcher.html?raw';
import type { LauncherRequest } from './launcherProtocol';

const invoke = vi.fn();
const listen = vi.fn();
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen }));

it('only opens a selection from the current launcher query and session', async () => {
  vi.useFakeTimers();
  const shell = new DOMParser().parseFromString(html, 'text/html');
  document.body.replaceChildren(...Array.from(shell.body.children));
  HTMLElement.prototype.scrollIntoView = vi.fn();
  await import('./launcher');

  const input = document.querySelector('input')!;
  const press = (key: string) => fireEvent.keyDown(input, { key });
  const request = (): LauncherRequest => invoke.mock.lastCall![1].request;
  const reply = (lookup: LauncherRequest, reorder = false) =>
    listen.mock.calls[0][1]({
      payload: {
        ...lookup,
        theme: {},
        placeholder: 'Search',
        rows: [
          ...(reorder
            ? [{ kind: 'result', id: 'zero', title: 'Late hit' }]
            : []),
          { kind: 'result', id: 'one', title: 'First' },
          { kind: 'result', id: 'two', title: 'Second' },
        ],
      },
    });

  expect(document.activeElement).toBe(input);
  const initial = request();
  reply(initial);
  const preview = document.getElementById('preview')!;
  const sendPreview = (lookup: LauncherRequest, text: string) =>
    listen.mock.calls[0][1]({ payload: { ...lookup, text } });
  await vi.advanceTimersByTimeAsync(60);
  const first = request();
  expect(first.preview).toBe('one');
  sendPreview(first, 'Preview of first');
  expect(preview.textContent).toContain('Preview of first');
  press('ArrowDown');
  expect(preview.textContent).not.toContain('Preview of first');
  press('ArrowUp');
  await vi.advanceTimersByTimeAsync(60);
  sendPreview(request(), 'Updated first');
  sendPreview(first, 'Outdated first');
  expect(preview.textContent).toContain('Updated first');
  invoke.mockClear();
  fireEvent.input(input, { target: { value: 'draft' } });
  reply(initial);
  sendPreview(first, 'Outdated first');
  expect(preview.hidden).toBe(false);
  expect(preview.textContent).toContain('Updated first');
  expect(preview.textContent).not.toContain('Outdated first');
  const list = document.getElementById('results')!;
  expect(list.inert).toBe(true);
  expect(list.children).toHaveLength(2);
  fireEvent.click(list.firstElementChild!);
  press('Enter');
  await Promise.resolve();
  expect(invoke).toHaveBeenCalledTimes(1);
  const query = request();
  expect(query.query).toBe('draft');

  reply(query);
  expect(list.inert).toBe(false);
  expect(preview.textContent).toContain('Updated first');
  await vi.advanceTimersByTimeAsync(60);
  expect(request().query).toBe('draft');
  expect(request().preview).toBe('one');
  sendPreview(request(), 'New draft excerpt');
  expect(preview.querySelector('mark')?.textContent).toBe('draft');
  press('ArrowDown');
  expect(preview.textContent).not.toContain('New draft excerpt');
  await vi.advanceTimersByTimeAsync(60);
  expect(request().preview).toBe('two');
  sendPreview(request(), 'A <b>draft</b>');
  expect(preview.querySelector('mark')?.textContent).toBe('draft');
  expect(preview.querySelector('b')).toBeNull();
  // A better title match arrives after the user chose the second hit.
  reply(query, true);
  expect(document.querySelector('[aria-selected=true]')?.textContent).toContain(
    'Second',
  );
  expect(preview.querySelector('mark')?.textContent).toBe('draft');
  press('Enter');
  await Promise.resolve();
  expect(invoke).toHaveBeenLastCalledWith('launcher_request', {
    request: { ...query, pick: 'two' },
  });

  input.blur();
  window.dispatchEvent(new CustomEvent('atomic-launcher-show'));
  await Promise.resolve();
  expect(request().session).not.toBe(initial.session);
  expect(input.value).toBe('');
  expect(document.activeElement).toBe(input);
  reply(initial);
  expect(document.querySelector('[data-index]')).toBeNull();
  press('Escape');
  expect(invoke).toHaveBeenLastCalledWith('launcher_hide');
  vi.useRealTimers();
});
