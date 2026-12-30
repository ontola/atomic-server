// @vitest-environment jsdom
// @wc-ignore-file
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider, type DefaultTheme } from 'styled-components';
import { EditableTitle } from '@tomic/resource-ui/components/EditableTitle';

const rights = vi.hoisted(() => ({
  access: 'write' as string | undefined,
  agent: { subject: 'did:ad:agent:me' } as object | undefined,
}));

vi.mock('@tomic/react', () => ({
  StoreEvents: { ResourceManuallyCreated: 'created' },
  useCurrentAgent: () => [rights.agent],
  useWriteAccess: () => rights.access,
  useStore: () => ({
    consumeRecentlyCreated: () => false,
    on: () => () => undefined,
  }),
  useTitle: () => ['Title', vi.fn()],
}));
vi.mock('@tomic/resource-ui/hooks/useInlineTitleAffordances', () => ({
  useInlineTitleAffordances: () => true,
}));
// Referred to by selector in EditableTitle's styles, so it must be styled.
vi.mock('@tomic/ui/components/Row', async () => ({
  Flex: (await import('styled-components')).styled.div``,
}));
// The picker is mounted by EditableTitle, outside the title it is opened from.
vi.mock('@tomic/resource-ui/components/ResourceDecorations', async () => ({
  AffordanceRow: (await import('styled-components')).styled.div``,
  TitleIcon: ({ onPickIcon }: { onPickIcon: () => void }) => (
    <button
      onClick={e => {
        // Like the real one (see ResourceDecorations.test.tsx).
        e.stopPropagation();
        onPickIcon();
      }}
    >
      icon
    </button>
  ),
  TitleDecorationAffordances: ({ onPickIcon }: { onPickIcon: () => void }) => (
    <button onClick={onPickIcon}>Add icon</button>
  ),
  IconPickerDialog: ({ show }: { show: boolean }) => (
    <div data-testid='picker'>{show ? 'open' : 'closed'}</div>
  ),
}));

afterEach(() => {
  cleanup();
  rights.access = 'write';
  rights.agent = { subject: 'did:ad:agent:me' };
});

const theme = {
  size: () => '1rem',
  margin: 1,
  fontSizeH1: 2,
  radius: '4px',
  fontFamilyHeader: 'sans-serif',
  animation: { duration: '0s' },
  colors: new Proxy({}, { get: () => '#000' }),
} as unknown as DefaultTheme;

const title = () => (
  <ThemeProvider theme={theme}>
    <EditableTitle resource={resource} withDecorations />
  </ThemeProvider>
);
const renderTitle = () => render(title());

const resource = { subject: 'did:ad:page', __internalObject: {} } as never;

describe('EditableTitle icon picker', () => {
  it('mounts no picker until one is asked for', () => {
    renderTitle();

    expect(screen.queryByTestId('picker')).toBeNull();
  });

  it.each(['icon', 'Add icon'])(
    'opens one picker from the "%s" button, outside the title, without editing it',
    name => {
      renderTitle();

      fireEvent.click(screen.getByText(name, { selector: 'button' }));

      const picker = screen.getByTestId('picker');
      expect(picker.textContent).toBe('open');
      expect(picker.closest('h1')).toBeNull();
      expect(screen.queryByRole('textbox')).toBeNull();
      expect(screen.getAllByTestId('picker')).toHaveLength(1);
    },
  );
});

describe('EditableTitle rights', () => {
  const click = () => fireEvent.click(screen.getByTestId('editable-title'));

  it.each(['read', 'append'])(
    'stays a plain title with only the right to %s',
    access => {
      rights.access = access;
      renderTitle();
      click();

      expect(screen.queryByRole('textbox')).toBeNull();
    },
  );

  it('stays a plain title for someone who is not signed in', () => {
    rights.access = undefined;
    rights.agent = undefined;
    renderTitle();
    click();

    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('opens while the rights are not known, and closes when they are not enough', () => {
    rights.access = undefined;
    const { rerender } = renderTitle();
    click();
    expect(screen.queryByRole('textbox')).not.toBeNull();

    rights.access = 'read';
    rerender(title());
    expect(screen.queryByRole('textbox')).toBeNull();
  });
});
