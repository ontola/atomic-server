// @vitest-environment jsdom
// @wc-ignore-file
import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const pointers: Record<string, string> = {};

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

import { useHiddenDriveSubjects } from './useVisibleDriveChildren';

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
});
