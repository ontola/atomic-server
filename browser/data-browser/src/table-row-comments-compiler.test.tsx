// @vitest-environment jsdom
// @wc-ignore-file
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import * as React from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import { styled, ThemeProvider, type DefaultTheme } from 'styled-components';
import { FaMessage, FaRegMessage } from 'react-icons/fa6';
import { transformSync } from 'oxc-transform-react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import {
  core,
  StoreContext,
  taskSchema,
  unknownSubject,
  useArray,
  useMemberFromCollection,
  useResource,
  type Store,
} from '@tomic/react';
import { AgentAvatar } from '@tomic/resource-ui/components/Presence/AgentAvatar';
import { resourceTheme } from '@tomic/resource-ui/theme';
import { defaultUITheme } from '@tomic/ui/theme';
import { testStore } from '../../lib/src/test-store.js';
import { useIsUnsavedDraft } from '../../table-page/src/TablePage/draftRow.js';
import { useAssigneeName } from '../../table-page/src/TablePage/TaskAssignees.js';

// Keep real Loro signing/materialization while loading its Node WASM entry.
vi.mock('loro-crdt/web', () => import('loro-crdt/nodejs'));

const stores: Store[] = [];

afterEach(() => {
  cleanup();
  for (const store of stores.splice(0)) store.setServerConnected(false);
  vi.restoreAllMocks();
});

function compiledRowComments() {
  // Match the production transform: ordinary Vitest renders do not reproduce
  // memoization of rowIsCommentable on a stable mutable Resource handle.
  const filename = resolve(
    process.cwd(),
    '../table-page/src/TablePage/RowCommentButton.tsx',
  );
  const compiled = transformSync(filename, readFileSync(filename, 'utf8'), {
    jsx: { runtime: 'automatic' },
    reactCompiler: { target: '19' },
  });
  expect(compiled.fatal).toBe(false);
  expect(compiled.errors.filter(error => error.severity === 'Error')).toEqual(
    [],
  );
  expect(compiled.code).toContain('react/compiler-runtime');

  const TablePageContext = React.createContext({
    rowSource: (_index: number) => ({ kind: 'session' as const, key: '' }),
  });
  const toggleCommentsFor = vi.fn();
  const imports = {
    react: React,
    'react/jsx-runtime': jsxRuntime,
    'react/compiler-runtime': createRequire(filename)('react/compiler-runtime'),
    'styled-components': { styled },
    'react-icons/fa6': { FaMessage, FaRegMessage },
    '@tomic/react': {
      taskSchema,
      unknownSubject,
      useArray,
      useMemberFromCollection,
      useResource,
    },
    '@tomic/resource-ui/components/Presence/AgentAvatar': { AgentAvatar },
    '@tomic/resource-ui/theme': { resourceTheme },
    '@tomic/resource-ui/context/RightPanelContext': {
      useRightPanel: () => ({
        activePanel: undefined,
        commentSubject: undefined,
        toggleCommentsFor,
      }),
    },
    '@tomic/resource-ui/hooks/useCommentCount': {
      useCommentCount: () => ({ count: 0, hasUnseen: false }),
    },
    './tablePageContext.js': { TablePageContext },
    './TaskAssignees.js': { useAssigneeName },
    './draftRow.js': { useIsUnsavedDraft },
  };
  const executable = compiled.code
    .replace(
      /import \{([^}]+)\} from "([^"]+)";/g,
      (_statement, names: string, source: string) =>
        `const {${names.replace(/\bas\b/g, ':')}} = imports[${JSON.stringify(source)}];`,
    )
    .replace(/export function /g, 'function ');
  const RowCommentButton = new Function(
    'imports',
    `${executable}; return RowCommentButton;`,
  )(imports) as (props: { rowIndex: number }) => React.JSX.Element | null;

  return { RowCommentButton, TablePageContext, toggleCommentsFor };
}

it('reveals comments after a real save without remounting the compiled row or its focused draft', async () => {
  const { store, posted } = await testStore({ connect: false });
  stores.push(store);
  const row = await store.newResource({
    isA: core.classes.class,
    noParent: true,
    deferGenesis: true,
  });
  const subject = row.subject;
  const { RowCommentButton, TablePageContext, toggleCommentsFor } =
    compiledRowComments();
  const mounted = vi.fn();
  const unmounted = vi.fn();

  function Row() {
    React.useEffect(() => {
      mounted();

      return () => unmounted();
    }, []);

    return (
      <div>
        <input aria-label='row draft' defaultValue='Keep this draft' />
        <RowCommentButton rowIndex={0} />
      </div>
    );
  }

  render(
    <StoreContext value={store}>
      <ThemeProvider theme={defaultUITheme as unknown as DefaultTheme}>
        <TablePageContext
          value={{ rowSource: () => ({ kind: 'session', key: subject }) }}
        >
          <Row />
        </TablePageContext>
      </ThemeProvider>
    </StoreContext>,
  );
  const input = screen.getByRole('textbox', { name: 'row draft' });
  fireEvent.change(input, { target: { value: 'Keep my typed draft' } });
  input.focus();
  expect(row.new).toBe(true);
  expect(screen.queryByTestId('row-comment-button')).toBeNull();

  // Changing content alone must not make an unsigned draft commentable.
  await act(async () => {
    await row.set(core.properties.name, 'Saved row', false);
  });
  expect(screen.queryByTestId('row-comment-button')).toBeNull();
  await act(async () => {
    expect(await row.saveWithReceipt()).toEqual({
      status: 'persisted',
      boundary: 'server-accepted',
    });
  });

  expect(row.new).toBe(false);
  expect(row.subject).toBe(subject);
  expect(store.getResourceLoading(subject)).toBe(row);
  expect(posted).toHaveLength(1);
  const button = screen.getByTestId('row-comment-button');
  expect(screen.getByRole('textbox', { name: 'row draft' })).toBe(input);
  expect((input as HTMLInputElement).value).toBe('Keep my typed draft');
  expect(document.activeElement).toBe(input);
  expect(mounted).toHaveBeenCalledTimes(1);
  expect(unmounted).not.toHaveBeenCalled();
  fireEvent.click(button);
  expect(toggleCommentsFor).toHaveBeenCalledExactlyOnceWith(subject);
});

it('retargets a mounted compiled gutter without exposing or opening comments for the previous row', async () => {
  const { store } = await testStore({ connect: false });
  stores.push(store);
  const first = await store.newResource({ noParent: true, deferGenesis: true });
  const second = await store.newResource({
    noParent: true,
    deferGenesis: true,
  });
  await first.set(core.properties.name, 'First', false);
  await second.set(core.properties.name, 'Second', false);
  await first.saveWithReceipt();
  const { RowCommentButton, TablePageContext, toggleCommentsFor } =
    compiledRowComments();
  const view = (key: string) => (
    <StoreContext value={store}>
      <ThemeProvider theme={defaultUITheme as unknown as DefaultTheme}>
        <TablePageContext
          value={{ rowSource: () => ({ kind: 'session', key }) }}
        >
          <RowCommentButton rowIndex={0} />
        </TablePageContext>
      </ThemeProvider>
    </StoreContext>
  );
  const { rerender } = render(view(first.subject));
  expect(screen.getByTestId('row-comment-button')).toBeTruthy();
  rerender(view(second.subject));
  expect(second.new).toBe(true);
  expect(screen.queryByTestId('row-comment-button')).toBeNull();

  await act(async () => {
    await second.saveWithReceipt();
  });
  fireEvent.click(screen.getByTestId('row-comment-button'));
  expect(toggleCommentsFor).toHaveBeenCalledExactlyOnceWith(second.subject);
});
