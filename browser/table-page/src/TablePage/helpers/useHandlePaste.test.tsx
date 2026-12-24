// @vitest-environment jsdom
// @wc-ignore-file
import { expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { Datatype, type Collection, type Resource } from '@tomic/react';
import { useHandlePaste } from './useHandlePaste.js';

const toast = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('react-hot-toast', () => ({ default: toast }));
const row = vi.hoisted(() => {
  const values = new Map<string, unknown>();

  return {
    subject: 'did:ad:row',
    values,
    get: (property: string) => values.get(property),
    set: async (property: string, value: unknown) => {
      values.set(property, value);
    },
    save: vi.fn(),
  };
});
vi.mock('@tomic/react', async original => ({
  ...(await original<typeof import('@tomic/react')>()),
  useStore: () => ({ getResource: async () => row }),
  getEffectiveConstraint: () => ({ minimum: 1 }),
}));
vi.mock('@tomic/resource-ui/ResourceUIHost', () => ({
  useSettings: () => ({ contentLanguage: 'en' }),
}));

it('says once how many values did not fit, and pastes the others', async () => {
  const table = { subject: 'did:ad:table' } as Resource;
  const { result } = renderHook(() =>
    useHandlePaste(
      table,
      {
        getMemberWithIndex: async () => row.subject,
      } as unknown as Collection,
      { subject: 'did:ad:class' } as Resource,
      () => {},
      () => {},
    ),
  );
  const cell = (property: string, data: string) => ({
    index: [0, { property: { subject: property, datatype: Datatype.INTEGER } }],
    data,
  });
  await result.current([
    cell('a', '0'),
    cell('b', '5'),
    cell('c', '-3'),
  ] as never);

  expect(Object.fromEntries(row.values)).toEqual({ b: 5 });
  expect(toast.error).toHaveBeenCalledExactlyOnceWith(
    '2 values are outside the range of their column and were left out.',
  );
});
