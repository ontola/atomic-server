// @vitest-environment jsdom
// @wc-ignore-file
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider } from 'styled-components';
import { buildTheme } from '@tomic/ui/buildTheme';
import { EmbedBack, hasBackArrow, reportHeader } from './EmbedBack';

const heard: unknown[] = [];

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['requestAnimationFrame', 'cancelAnimationFrame'],
  });
  window.AtomicFlutter = {
    postMessage: message => heard.push(JSON.parse(message)),
  };
});

afterEach(() => {
  cleanup();
  delete window.AtomicFlutter;
  delete window.atomicEmbed;
  heard.length = 0;
  vi.useRealTimers();
});

const show = () =>
  render(
    <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
      <EmbedBack />
    </ThemeProvider>,
  );

it('is only there when the app asks for it', () => {
  // As `kEmbedBackQuery` in the Flutter app's resource_view.dart writes it.
  expect(hasBackArrow('?subject=did%3Aad%3Ax&back=1')).toBe(true);
  expect(hasBackArrow('?subject=did%3Aad%3Ax')).toBe(false);
  expect(hasBackArrow('?subject=did%3Aad%3Ax&lock=1')).toBe(false);
});

it('leaves going back to the app', () => {
  const back = vi.fn();
  window.atomicEmbed = { back } as unknown as typeof window.atomicEmbed;
  show();
  fireEvent.click(screen.getByRole('button', { name: 'Back' }));

  expect(heard).toEqual([{ method: 'back' }]);
  expect(back).not.toHaveBeenCalled();
});

it('goes back in the page itself without an app', () => {
  delete window.AtomicFlutter;
  const back = vi.fn();
  window.atomicEmbed = { back } as unknown as typeof window.atomicEmbed;
  show();
  fireEvent.click(screen.getByRole('button', { name: 'Back' }));

  expect(back).toHaveBeenCalledOnce();
});

it('reports the header once it is painted, not when it is gone by then', () => {
  reportHeader('did:ad:x');
  expect(heard).toEqual([]);
  vi.advanceTimersByTime(100);
  expect(heard).toEqual([{ method: 'header', subject: 'did:ad:x' }]);

  // A page of the app's own has no subject.
  reportHeader();
  vi.advanceTimersByTime(100);
  expect(heard.at(-1)).toEqual({ method: 'header' });

  reportHeader('did:ad:gone')();
  vi.advanceTimersByTime(100);
  expect(heard).toHaveLength(2);
});
