// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import {
  core,
  dataBrowser,
  Resource,
  Store,
  StoreContext,
  taskSchema,
} from '@tomic/react';
import { buildTheme, ThemeProvider } from '../../test/providers';
import { ResourceGlyph } from './ResourceGlyph';

const { status, completedAt, assignees } = taskSchema.properties;
const { Todo, Done } = taskSchema.tags;

afterEach(cleanup);

async function showRow(shortname: string, columns: string[] = []) {
  const store = new Store({ serverUrl: 'https://example.com', connect: false });
  const cls = new Resource('atomic:row-class');
  const row = new Resource('atomic:row');

  for (const r of [cls, row]) {
    r.setStore(store);
    store.addResource(r);
  }

  await cls.set(core.properties.shortname, shortname, false);
  await cls.set(core.properties.recommends, columns, false);
  await row.set(core.properties.isA, [cls.subject], false);

  render(
    <StoreContext.Provider value={store}>
      <ThemeProvider theme={buildTheme()}>
        <ResourceGlyph resource={row} />
      </ThemeProvider>
    </StoreContext.Provider>,
  );

  return row;
}

it('tracks completion and reopening on a drive-specific task class', async () => {
  const row = await showRow('task');
  expect(screen.getByRole('img', { name: 'Open' })).toBeTruthy();
  await act(() => row.set(completedAt, 123, false));
  expect(screen.getByRole('img', { name: 'Done' })).toBeTruthy();
  await act(() => row.set(status, [Todo], false));
  expect(screen.getByRole('img', { name: 'Open' })).toBeTruthy();
});

it('recognizes a task column without a value and respects a custom emoji', async () => {
  const row = await showRow('work-item', [status]);
  expect(screen.getByRole('img', { name: 'Open' })).toBeTruthy();
  await act(() => row.set(status, [Done], false));
  expect(screen.getByRole('img', { name: 'Done' })).toBeTruthy();
  await act(() => row.set(dataBrowser.properties.emoji, '📌', false));
  expect(screen.queryByRole('img')).toBeNull();
  expect(screen.getByText('📌')).toBeTruthy();
});

it('can show status before the schema arrives without treating every assignment as a task', async () => {
  const row = await showRow('client');
  await act(() => row.set(assignees, ['atomic:me'], false));
  expect(screen.queryByRole('img')).toBeNull();
  await act(() => row.set(status, [Done], false));
  expect(screen.getByRole('img', { name: 'Done' })).toBeTruthy();
});
