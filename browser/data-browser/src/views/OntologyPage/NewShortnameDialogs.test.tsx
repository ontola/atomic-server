// @vitest-environment jsdom
// @wc-ignore-file
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider, type DefaultTheme } from 'styled-components';
import type { Resource } from '@tomic/react';
import { NewClassButton } from './NewClassButton';
import { NewPropertyButton } from './NewPropertyButton';

const { newClass, newProperty } = vi.hoisted(() => ({
  newClass: vi.fn(async () => 'class'),
  newProperty: vi.fn(async () => 'property'),
}));

vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useStore: () => ({}),
}));
vi.mock('./ontologyUtils', () => ({
  newClass,
  newProperty,
  subjectForClass: (_: unknown, shortname: string) =>
    `https://example.com/ontology/class/${shortname}`,
}));
vi.mock('./OntologyContext', () => ({
  useOntologyContext: () => ({ addProperty: vi.fn() }),
}));
vi.mock('./PropertyDatatypePicker', () => ({ datatypeOptions: [] }));
// An always-open dialog: what is under test is the shortname field.
vi.mock('../../components/Dialog', () => ({
  Dialog: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  DialogContent: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
  DialogActions: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
  useDialog: ({ onSuccess }: { onSuccess: () => void }) => [
    {},
    () => undefined,
    (success: boolean) => success && onSuccess(),
    true,
  ],
}));

afterEach(cleanup);
beforeEach(() => {
  newClass.mockClear();
  newProperty.mockClear();
});

const theme = {
  size: () => '1rem',
  margin: 1,
  radius: '4px',
  animation: { duration: '0s' },
  colors: new Proxy({}, { get: () => '#000' }),
} as unknown as DefaultTheme;

const resource = { subject: 'https://example.com/ontology' } as Resource;

/**
 * Types `text` one key at a time, as a person does: each key is appended to
 * what the field shows *now*, so a dash the handler drops stays dropped.
 */
function typeInto(input: HTMLInputElement, text: string) {
  for (const key of text) {
    fireEvent.change(input, { target: { value: input.value + key } });
  }
}

describe.each([
  ['class', () => <NewClassButton resource={resource} />, newClass],
  [
    'property',
    () => <NewPropertyButton parent={resource as never} />,
    newProperty,
  ],
] as const)('new %s dialog shortname (#2993)', (_, renderButton, create) => {
  it('keeps the dashes you type and saves the hyphenated shortname', () => {
    render(<ThemeProvider theme={theme}>{renderButton()}</ThemeProvider>);
    const input = screen.getByPlaceholderText<HTMLInputElement>('shortname');

    typeInto(input, 'My-shortname');
    expect(input).toHaveProperty('value', 'my-shortname');

    fireEvent.click(screen.getByText('Save'));
    expect(create).toHaveBeenCalledWith(
      'my-shortname',
      expect.anything(),
      expect.anything(),
      ...(create === newProperty ? [expect.anything()] : []),
    );
  });

  it('drops a dangling dash when saving', () => {
    render(<ThemeProvider theme={theme}>{renderButton()}</ThemeProvider>);
    const input = screen.getByPlaceholderText<HTMLInputElement>('shortname');

    typeInto(input, 'my-');
    expect(input).toHaveProperty('value', 'my-');

    fireEvent.click(screen.getByText('Save'));
    expect(create).toHaveBeenCalledWith(
      'my',
      expect.anything(),
      expect.anything(),
      ...(create === newProperty ? [expect.anything()] : []),
    );
  });
});
