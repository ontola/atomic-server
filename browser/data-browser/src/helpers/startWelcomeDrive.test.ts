// @wc-ignore-file
import { expect, it, vi } from 'vitest';
import type { Store } from '@tomic/react';

vi.mock('../chunks/Templates/instantiate', () => ({
  instantiateTemplate: vi.fn(async () => ({
    subjects: { welcome: 'w', sketch: 's' },
  })),
  textToBlocks: vi.fn(() => ['text']),
  writeDocument: vi.fn(),
}));
const installWelcomeTasks = vi.hoisted(() => vi.fn());
vi.mock('./tasks/onboardingBoard', () => ({ installWelcomeTasks }));

import { startWelcomeDrive } from './startWelcomeDrive';
import {
  welcomeDriveTitle,
  welcomeTaskBlocks,
} from '../chunks/Templates/welcome';

const TASKS = [
  { id: 'edit', title: 'Edit this', description: '' },
  { id: 'table', title: 'Make a table', description: '', more: true },
] as const;

it('lands on the welcome drive without arming the title editor', async () => {
  const flagged = new Set<string>();
  const drive = { subject: 'did:ad:drive' };
  const store = {
    createDrive: vi.fn(async () => drive),
    isUnhostedDrive: () => true,
    notifyResourceManuallyCreated: vi.fn(async (r: { subject: string }) => {
      flagged.add(r.subject);
    }),
    // What EditableTitle calls when it mounts.
    consumeRecentlyCreated: (subject: string) => flagged.delete(subject),
    getResource: vi.fn(async () => ({ set: vi.fn(), save: vi.fn() })),
    getAgent: () => undefined,
  } as unknown as Store;

  await startWelcomeDrive(store, 'did:ad:personal', TASKS);

  expect(store.notifyResourceManuallyCreated).toHaveBeenCalled();
  expect(store.consumeRecentlyCreated(drive.subject)).toBe(false);
});

it('makes the drive, document and canvas from the template as it is now', async () => {
  const { instantiateTemplate } =
    await import('../chunks/Templates/instantiate');
  const store = {
    createDrive: vi.fn(async () => ({ subject: 'did:ad:drive' })),
    isUnhostedDrive: () => false,
    notifyResourceManuallyCreated: vi.fn(),
    consumeRecentlyCreated: vi.fn(),
    getResource: vi.fn(async () => ({ set: vi.fn(), save: vi.fn() })),
    getAgent: () => ({ subject: 'did:ad:me' }),
  } as unknown as Store;

  // The tasks are extra: the drive is there without them too.
  installWelcomeTasks.mockRejectedValueOnce(new Error('no longer private'));
  vi.spyOn(console, 'warn').mockImplementationOnce(() => {});
  const made = await startWelcomeDrive(store, 'did:ad:personal', TASKS);

  expect(made).toEqual({ drive: 'did:ad:drive', landing: 'w' });
  expect(store.createDrive).toHaveBeenCalledWith(
    welcomeDriveTitle(),
    expect.anything(),
  );
  const plan = vi.mocked(instantiateTemplate).mock.calls.at(-1)![1];

  expect(plan.parts.map(p => p.kind)).toEqual(['document', 'canvas']);
  expect(installWelcomeTasks.mock.lastCall!.slice(1, 4)).toEqual([
    'did:ad:me',
    { drive: 'did:ad:drive', document: 'w' },
    TASKS,
  ]);
});

it('lists each task under its heading, below the text', () => {
  const blocks = welcomeTaskBlocks(TASKS, { edit: 'e', table: 't' });
  expect(blocks.map(b => b.type)).toEqual([
    'heading',
    'taskList',
    'heading',
    'taskList',
  ]);
  expect(JSON.stringify(blocks[1])).toContain('"task":"e"');
  expect(JSON.stringify(blocks[3])).toContain('"task":"t"');
  expect(JSON.stringify(blocks[1])).not.toContain('Make a table');
});
