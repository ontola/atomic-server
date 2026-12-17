// @vitest-environment jsdom
// @wc-ignore-file
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { ThemeProvider } from 'styled-components';
import type { Resource } from '@tomic/react';
import { buildTheme } from '../../styling';
import { FieldList } from './FieldList';

const actions = vi.hoisted(() => ({
  createField: vi.fn(),
  error: vi.fn(),
}));
vi.mock('./useFormFieldPropertySync', () => ({
  useFormFieldPropertySync: () => ({ createField: actions.createField }),
}));
vi.mock('./useFormQuestions', () => ({ useFormQuestions: () => [] }));
vi.mock('@tomic/resource-ui/chunks/FormBuilder/useTableFormColumns', () => ({
  useTableFormColumns: () => ({ columns: [] }),
}));
vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useStore: () => ({}),
  useResource: () => ({ subject: 'page' }),
  useArray: () => [[], () => undefined],
}));
vi.mock('./AddFieldMenu', () => ({
  AddFieldMenu: ({ onAdd }: { onAdd: (type: 'date') => void }) => (
    <button title='Add field' onClick={() => onAdd('date')}>
      Add field
    </button>
  ),
}));
vi.mock('./ReorderableList', () => ({ ReorderableList: () => null }));
vi.mock('./FieldRow', () => ({ FieldRow: () => null }));
vi.mock('react-hot-toast', () => ({ default: { error: actions.error } }));

beforeEach(() => vi.resetAllMocks());
afterEach(cleanup);

function FieldsWithSettings({ selected }: { selected: (id?: string) => void }) {
  const [subject, setSubject] = React.useState<string>();
  const labelRef = React.useRef<HTMLInputElement>(null);

  return (
    <>
      <FieldList
        labelRef={labelRef}
        dataClassSubject='class'
        form={{ subject: 'form' } as Resource}
        ownsSchema
        pageSubject='page'
        selectedField={subject}
        onSelectField={id => {
          selected(id);
          setSubject(id);
        }}
      />
      {subject && <input key={subject} ref={labelRef} defaultValue='Date' />}
      <button>Other control</button>
    </>
  );
}

function renderFields() {
  const selected = vi.fn();
  render(
    <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
      <FieldsWithSettings selected={selected} />
    </ThemeProvider>,
  );

  return {
    selected,
    add: screen.getByTitle('Add field'),
    other: screen.getByRole('button', { name: 'Other control' }),
  };
}

it('does not start another addition until the prior field has finished saving', async () => {
  let finish!: (field: Resource) => void;
  actions.createField.mockImplementation(
    () =>
      new Promise<Resource>(resolve => {
        finish = resolve;
      }),
  );
  const { selected, add } = renderFields();
  add.focus();

  // Both activations happen before React commits the pending-state render.
  act(() => {
    fireEvent.click(add);
    fireEvent.click(add);
  });
  expect(actions.createField).toHaveBeenCalledTimes(1);
  expect(add.closest('fieldset')?.disabled).toBe(true);
  expect(selected).not.toHaveBeenCalled();
  // Chromium blurs a disabled focused button; jsdom's blur() is a no-op on
  // that disabled descendant, so explicitly focus the body for this step.
  document.body.tabIndex = -1;
  document.body.focus();
  document.body.removeAttribute('tabindex');
  expect(document.activeElement).toBe(document.body);

  await act(async () => finish({ subject: 'first-field' } as Resource));
  expect(selected).toHaveBeenCalledWith('first-field');
  expect(add.closest('fieldset')?.disabled ?? false).toBe(false);
  const input = screen.getByRole<HTMLInputElement>('textbox');
  expect(document.activeElement).toBe(input);
  expect([input.selectionStart, input.selectionEnd]).toEqual([0, 4]);

  add.focus();
  fireEvent.click(add);
  expect(actions.createField).toHaveBeenCalledTimes(2);
  await act(async () => finish({ subject: 'next-field' } as Resource));
  const next = screen.getByRole<HTMLInputElement>('textbox');
  expect(document.activeElement).toBe(next);
  expect([next.selectionStart, next.selectionEnd]).toEqual([0, 4]);
});

it('re-enables additions after a save refusal and keeps the error visible', async () => {
  actions.createField.mockRejectedValueOnce(new Error('Save refused'));
  actions.createField.mockResolvedValueOnce({ subject: 'retry-field' });
  const { selected, add } = renderFields();

  add.focus();
  await act(async () => {
    fireEvent.click(add);
    add.blur();
  });
  expect(actions.error).toHaveBeenCalledWith('Save refused');
  expect(selected).not.toHaveBeenCalled();
  expect(add.closest('fieldset')?.disabled ?? false).toBe(false);
  expect(document.activeElement).toBe(add);

  await act(async () => fireEvent.click(add));
  expect(actions.createField).toHaveBeenCalledTimes(2);
  expect(selected).toHaveBeenCalledWith('retry-field');
});

it('keeps focus on another control chosen while an addition saves', async () => {
  let finish!: (field: Resource) => void;
  actions.createField.mockImplementation(
    () =>
      new Promise<Resource>(resolve => {
        finish = resolve;
      }),
  );
  const { add, other, selected } = renderFields();
  add.focus();
  fireEvent.click(add);
  add.blur();
  other.focus();

  await act(async () => finish({ subject: 'field' } as Resource));
  expect(document.activeElement).toBe(other);
  expect(selected).not.toHaveBeenCalled();
});
