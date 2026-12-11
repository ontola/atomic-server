// @vitest-environment jsdom
// @wc-ignore-file
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ai, dataBrowser, notifications, server } from '@tomic/react';

const pointers: Record<string, string> = {};
const setup = vi.hoisted(() => ({ subjects: new Set<string>() }));

vi.mock('@tomic/react', async () => {
  const actual =
    await vi.importActual<typeof import('@tomic/react')>('@tomic/react');

  return {
    ...actual,
    useResource: (subject: string) => ({ subject }),
    useString: (_resource: unknown, property: string) => [pointers[property]],
  };
});
vi.mock('./useAppIdentitiesFolder', () => ({
  useAppIdentitiesFolder: () => 'https://drive.test/identities',
}));
vi.mock('@chunks/PluginRuns/useSyncableSetupSubjects', () => ({
  useSyncableSetupSubjects: () => setup.subjects,
}));

import { useHiddenDriveSubjects } from './useVisibleDriveChildren';

beforeEach(() => {
  for (const property of Object.keys(pointers)) delete pointers[property];
  setup.subjects = new Set();
});
afterEach(cleanup);

describe('useHiddenDriveSubjects', () => {
  it('hides the folder the drive points to for app identities', () => {
    const { result } = renderHook(() => useHiddenDriveSubjects('drive'));

    expect(result.current.has('https://drive.test/identities')).toBe(true);
  });

  it('leaves a folder with the same name that is not the pointer visible', () => {
    const { result } = renderHook(() => useHiddenDriveSubjects('drive'));

    // Hiding is by pointer only, never by name.
    expect(result.current.has('https://drive.test/my-app-identities')).toBe(
      false,
    );
  });

  it('combines system locations and validated setups without hiding installed principal Apps', () => {
    Object.assign(pointers, {
      [server.properties.defaultOntology]: 'https://drive.test/ontology',
      [dataBrowser.properties.commentsFolder]: 'https://drive.test/comments',
      [ai.properties.aiChatsFolder]: 'https://drive.test/chats',
      [notifications.properties.inbox]: 'https://drive.test/inbox',
      [dataBrowser.properties.trashFolder]: 'https://drive.test/trash',
    });
    // The setup hook validates stored role/identity markers; its own tests cover
    // that policy. This hook must union its output with the standard locations.
    setup.subjects = new Set(['did:ad:setup']);
    const { result } = renderHook(() => useHiddenDriveSubjects('drive'));

    expect(result.current).toEqual(
      new Set([
        ...Object.values(pointers),
        'https://drive.test/identities',
        'atomic:setup',
      ]),
    );
    expect(result.current.has('https://drive.test/principal-app')).toBe(false);
    expect(result.current.has('https://drive.test/my-app-identities')).toBe(
      false,
    );
  });

  it('reveals a promoted principal while retaining standard locations', () => {
    const app = 'https://drive.test/principal-app';
    setup.subjects = new Set([app]);
    const { result, rerender } = renderHook(() =>
      useHiddenDriveSubjects('drive'),
    );
    expect(result.current.has(app)).toBe(true);

    // A role change removes this resource from the validated setup set.
    setup.subjects = new Set();
    rerender();

    expect(result.current.has(app)).toBe(false);
    expect(result.current.has('https://drive.test/identities')).toBe(true);
  });
});
