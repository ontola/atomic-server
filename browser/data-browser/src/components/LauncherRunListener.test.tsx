// @vitest-environment jsdom
// @wc-ignore-file
import React from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  onClick: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('../actions/usePaletteItems', () => ({
  usePaletteItems: () => [{ id: 'new-document', onClick: m.onClick }],
}));
vi.mock('react-hot-toast', () => ({
  default: { error: m.toastError },
}));

import { LAUNCHER_RUN_EVENT, LauncherRunListener } from './LauncherBridge';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function run(id: string) {
  act(() => {
    window.dispatchEvent(new CustomEvent(LAUNCHER_RUN_EVENT, { detail: id }));
  });
}

it('runs the item the launcher picked', () => {
  render(<LauncherRunListener />);
  run('new-document');

  expect(m.onClick).toHaveBeenCalledOnce();
  expect(m.toastError).not.toHaveBeenCalled();
});

it('says so when the main window cannot run it', () => {
  render(<LauncherRunListener />);
  run('only-on-another-page');

  expect(m.onClick).not.toHaveBeenCalled();
  expect(m.toastError).toHaveBeenCalledOnce();
});
