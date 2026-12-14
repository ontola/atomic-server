import { describe, expect, it } from 'vitest';
import { conversations, taskSchema } from '@tomic/react';
import { resourceActions } from './resourceActions';
import type { ActionContext } from './types';

const byId = (id: string) => resourceActions.find(action => action.id === id)!;
const ME = 'did:ad:agent:me';

function ctx(
  values: Record<string, unknown>,
  extra: Partial<ActionContext> = {},
): ActionContext {
  return {
    subject: 'did:ad:message',
    canWrite: true,
    resource: {
      get: (prop: string) => values[prop],
      getClasses: () => (values.classes as string[] | undefined) ?? [],
    },
    store: { getAgent: () => ({ subject: ME }) },
    ...extra,
  } as unknown as ActionContext;
}

const { assignees, completedAt, status } = taskSchema.properties;

describe('assign actions', () => {
  it('offer Assign and Assign to me on any resource you may change', () => {
    const plain = ctx({});
    expect(byId('assign').available?.(plain)).toBe(true);
    expect(byId('assignMe').available?.(plain)).toBe(true);
  });

  it('hide them without write rights, and on a conversation', () => {
    const readOnly = ctx({}, { canWrite: false });
    expect(byId('assign').available?.(readOnly)).toBe(false);
    expect(byId('assignMe').available?.(readOnly)).toBe(false);

    const conversation = ctx({
      classes: [conversations.classes.conversation],
    });
    expect(byId('assign').available?.(conversation)).toBe(false);
  });

  it('hides Assign to me once you are assigned, in either spelling', () => {
    expect(byId('assignMe').available?.(ctx({ [assignees]: [ME] }))).toBe(
      false,
    );
    expect(
      byId('assignMe').available?.(ctx({ [assignees]: ['atomic:agent:me'] })),
    ).toBe(false);
  });
});

describe('mark done action', () => {
  const markDone = byId('markDone');

  it('shows only on something assigned, when you may change it', () => {
    expect(markDone.available?.(ctx({}))).toBe(false);
    expect(markDone.available?.(ctx({ [assignees]: [ME] }))).toBe(true);
    expect(
      markDone.available?.(ctx({ [assignees]: [ME] }, { canWrite: false })),
    ).toBe(false);
  });

  it('reads Reopen when done by completed-at or a legacy Done status', () => {
    expect(markDone.label(ctx({ [assignees]: [ME] }))).toBe('Mark done');
    expect(markDone.label(ctx({ [assignees]: [ME], [completedAt]: 1 }))).toBe(
      'Reopen',
    );
    expect(
      markDone.label(
        ctx({ [assignees]: [ME], [status]: [taskSchema.tags.Done] }),
      ),
    ).toBe('Reopen');
  });
});
