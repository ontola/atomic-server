// @vitest-environment jsdom
// @wc-ignore-file
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react';
import {
  core,
  Datatype,
  type Property,
  Resource,
  Store,
  StoreContext,
  taskSchema,
} from '@tomic/react';
import { afterEach, expect, it, vi } from 'vitest';
import { buildTheme, ThemeProvider } from '../../../test/providers';
import { KanbanCard } from './KanbanCard.js';

afterEach(cleanup);

function renderCard(names: string[]) {
  const store = new Store({ serverUrl: 'https://example.com', connect: false });
  const field: Property = {
    subject: taskSchema.properties.assignees,
    shortname: 'assignees',
    datatype: Datatype.RESOURCEARRAY,
    description: '',
  };
  const column = new Resource(field.subject);
  column.applyHydratedValues([
    [core.properties.name, 'Owners'],
    [core.properties.shortname, field.shortname],
    [core.properties.datatype, field.datatype],
  ]);
  store.addResource(column);
  const subjects = names.map((name, i) => {
    const agent = new Resource(`https://example.com/agent/${i}`);
    agent.applyHydratedValues([[core.properties.name, name]]);
    store.addResource(agent);

    return agent.subject;
  });
  const row = new Resource('https://example.com/task');
  row.applyHydratedValues([
    [core.properties.name, 'Plan launch'],
    [field.subject, subjects],
  ]);
  store.addResource(row);
  const onOpen = vi.fn();
  const navigate = vi.fn(async () => {});

  render(
    <StoreContext value={store}>
      <ThemeProvider
        theme={buildTheme()}
        hostOverrides={{ navigateWithTransition: navigate }}
      >
        <KanbanCard
          subject={row.subject}
          fields={[field]}
          readOnly={false}
          onOpen={onOpen}
        />
      </ThemeProvider>
    </StoreContext>,
  );

  return { onOpen, navigate };
}

it('labels the group with the column name and keeps profile clicks separate from card clicks', () => {
  const { onOpen, navigate } = renderCard(['Ada', 'Grace']);
  const group = screen.getByRole('group', { name: 'Owners' });
  expect(group.title).toBe('Owners');
  expect(screen.queryByText('Owners')).toBeNull();
  const ada = within(group).getByRole('link', { name: 'Ada' });
  expect(ada.title).toContain('Owners');
  expect(
    within(group).getByRole('link', { name: 'Grace' }).textContent,
  ).toContain('Grace');
  expect(group.querySelectorAll('[data-agent-avatar]')).toHaveLength(2);
  fireEvent.click(ada);
  expect(navigate).toHaveBeenCalledWith(
    `/show?subject=${encodeURIComponent('https://example.com/agent/0')}`,
  );
  expect(onOpen).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId('kanban-card'));
  expect(onOpen).toHaveBeenCalledWith('https://example.com/task');
});

it('omits empty assignments', () => {
  renderCard([]);
  expect(screen.queryByRole('group')).toBeNull();
  expect(screen.queryByText('Owners')).toBeNull();
});
