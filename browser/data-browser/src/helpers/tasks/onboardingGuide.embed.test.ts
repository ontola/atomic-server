import { core, type Resource, type Store } from '@tomic/react';
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { setActionsHost } from '../../embed/hostActions';
import { enableEmbedMode } from '../embedMode';
import { openTaskGuide } from './onboardingGuide';

const row = (step: string) =>
  ({
    subject: 'atomic:row',
    get: (property: string) =>
      ({
        [core.properties.localId]: `atomic.onboarding.v1:${step}`,
        [core.properties.parent]: 'atomic:board',
        'https://atomicdata.dev/properties/drive': 'atomic:drive',
      })[property],
  }) as unknown as Resource;
const store = { notifyError: vi.fn() } as unknown as Store;
const settings = {
  drive: 'atomic:drive',
  setDrive: vi.fn(),
  sideBarDockable: true,
  setSideBarLocked: vi.fn(),
};
const navigate = vi.fn().mockResolvedValue(undefined);
const open = (step: string) =>
  openTaskGuide(row(step), store, settings, navigate);

beforeAll(enableEmbedMode);
beforeEach(() => navigate.mockClear());

it('leaves a lesson to the app the page runs in', async () => {
  const call = vi.fn().mockResolvedValue(true);
  setActionsHost({ call });

  for (const step of ['profile', 'table', 'form', 'message', 'ai', 'name']) {
    expect(open(step)).toBe(true);
    expect(call).toHaveBeenLastCalledWith('openPractice', [
      step,
      'atomic:row',
      'atomic:drive',
    ]);
  }

  await new Promise(resolve => setTimeout(resolve));
  expect(navigate).not.toHaveBeenCalled();
});

it('shows the task on its board when the app has no place for it', async () => {
  setActionsHost({ call: vi.fn().mockRejectedValue(new Error('unknown')) });
  expect(open('profile')).toBe(true);
  await vi.waitFor(() => expect(navigate).toHaveBeenCalledOnce());
  expect(navigate.mock.calls[0][0]).toContain('task=atomic');
});

it('keeps the exercises on the board itself there', () => {
  const call = vi.fn();
  setActionsHost({ call });
  expect(open('timer')).toBe(false);
  expect(open('finish')).toBe(false);
  expect(open('desktop')).toBe(false);
  expect(call).not.toHaveBeenCalled();
});
