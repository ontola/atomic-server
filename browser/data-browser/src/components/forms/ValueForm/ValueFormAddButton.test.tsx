// @vitest-environment jsdom
// @wc-ignore-file
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Datatype, Resource } from '@tomic/react';
import { ValueFormAddButton } from './ValueFormAddButton';

const state = vi.hoisted(() => ({
  canWrite: true,
  value: undefined as unknown,
}));

vi.mock('@tomic/react', () => ({
  useValue: () => [state.value],
  useCanWrite: () => state.canWrite,
}));

vi.mock('@tomic/resource-ui/components/forms/ValueForm/ValueForm', () => ({
  ValueForm: () => <p>the value</p>,
}));

vi.mock('@tomic/ui/components/SkeletonButton', () => ({
  SkeletonButton: (props: { children: React.ReactNode }) => (
    <button>{props.children}</button>
  ),
}));

afterEach(cleanup);

const view = () =>
  render(
    <ValueFormAddButton
      resource={{} as Resource}
      propertyURL='description'
      datatype={'markdown' as Datatype}
      buttonLabel='Add description'
    />,
  ).container;

it('offers to add a value to whoever may write', () => {
  state.canWrite = true;
  state.value = undefined;
  expect(view().textContent).toBe('Add description');
});

it('offers nothing to someone who may only read (#3371)', () => {
  state.canWrite = false;
  state.value = undefined;
  expect(view().textContent).toBe('');
});

it('still shows a value to someone who may only read', () => {
  state.canWrite = false;
  state.value = 'About this drive';
  expect(view().textContent).toBe('the value');
});
