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
  type Agent,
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

function renderCard(names: (string | undefined)[], showTaskTimer = false) {
  const store = new Store({ serverUrl: 'https://example.com', connect: false });
  const field: Property = {
    subject: taskSchema.properties.assignees,
    shortname: 'assignees',
    datatype: Datatype.RESOURCEARRAY,
    description: '',
  };
  const column = new Resource(field.subject);
  column.applyHydratedValues([
    [core.properties.name, 'Assignees'],
    [core.properties.shortname, field.shortname],
    [core.properties.datatype, field.datatype],
  ]);
  store.addResource(column);
  const subjects = names.map((name, i) => {
    const agent = new Resource(
      name
        ? `https://example.com/agent/${i}`
        : `atomic:agent:${String(i).repeat(43)}`,
    );
    agent.applyHydratedValues(
      name
        ? [[core.properties.name, name]]
        : [[core.properties.isA, [core.classes.agent]]],
    );
    store.addResource(agent);

    return agent.subject;
  });

  if (subjects.length) {
    vi.spyOn(store, 'getAgent').mockReturnValue({
      subject: subjects[0],
    } as Agent);
  }

  const row = new Resource('https://example.com/task');
  row.applyHydratedValues([
    [core.properties.name, 'Plan launch'],
    [field.subject, subjects],
  ]);
  store.addResource(row);
  const onOpen = vi.fn();
  const drag = vi.fn();
  const startTimer = vi.fn();
  const navigate = vi.fn(async () => {});

  render(
    <StoreContext value={store}>
      <ThemeProvider
        theme={buildTheme()}
        hostOverrides={{
          navigateWithTransition: navigate,
          TaskTimerControl: () => (
            <button type='button' onClick={startTimer}>
              Start task timer
            </button>
          ),
        }}
      >
        <div role='presentation' onMouseDown={drag} onTouchStart={drag}>
          <KanbanCard
            subject={row.subject}
            fields={[field]}
            readOnly={false}
            showTaskTimer={showTaskTimer}
            onOpen={onOpen}
          />
        </div>
      </ThemeProvider>
    </StoreContext>,
  );

  return { onOpen, navigate, startTimer, drag };
}

it('keeps timer presses separate from card drags and opening a task', () => {
  const { onOpen, startTimer, drag } = renderCard([], true);
  const timer = screen.getByRole('button', { name: 'Start task timer' });
  fireEvent.mouseDown(timer);
  fireEvent.touchStart(timer);
  fireEvent.click(timer);
  expect(startTimer).toHaveBeenCalledOnce();
  expect(drag).not.toHaveBeenCalled();
  expect(onOpen).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Open' }));
  expect(onOpen).toHaveBeenCalledOnce();
});

it('labels the group with the column name and keeps profile clicks separate from card clicks', () => {
  const { onOpen, navigate } = renderCard(['Ada', 'Grace']);
  const group = screen.getByRole('group', { name: 'Assignees' });
  expect(group.title).toBe('Assignees');
  expect(screen.queryByText('Assignees')).toBeNull();
  const ada = within(group).getByRole('link', { name: 'Ada' });
  expect(ada.title).toContain('Assignees');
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

it('labels nameless assignees without exposing their IDs in names or avatar tooltips', () => {
  renderCard([undefined, undefined]);
  const group = screen.getByRole('group', { name: 'Assignees' });
  expect(group.textContent).not.toContain('atomic:agent:');

  for (const name of ['You', 'Someone']) {
    const link = within(group).getByRole('link', { name });
    expect(link.textContent).toContain(name);
    expect(link.title).toBe(`Assignees · ${name}`);
    expect(
      link.querySelector('[data-agent-avatar]')?.getAttribute('title'),
    ).toBe(name);
  }
});

it('omits empty assignments', () => {
  renderCard([]);
  expect(screen.queryByRole('group')).toBeNull();
  expect(screen.queryByText('Assignees')).toBeNull();
});
