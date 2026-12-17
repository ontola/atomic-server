import { describe, expect, it } from 'vitest';
import {
  builtInTaskWorkflow,
  isWorkflowComplete,
  parseTaskWorkflow,
  workflowStatusChange,
} from './task-schema.js';

const custom = {
  status: 'did:ad:the-status-property',
  todo: 'did:ad:queued',
  doing: 'did:ad:working',
  complete: 'did:ad:delivered',
  terminal: ['did:ad:cancelled'],
};

describe('table task workflow', () => {
  it('uses stable IDs, including identifiers in their other spelling', () => {
    expect(parseTaskWorkflow(custom)).toEqual(custom);
    expect(isWorkflowComplete(custom, ['atomic:delivered'])).toBe(true);
    expect(isWorkflowComplete(custom, ['atomic:cancelled'])).toBe(true);
    expect(
      parseTaskWorkflow({ ...custom, doing: 'atomic:queued' }),
    ).toBeUndefined();
  });

  it('only moves a definite Todo to Doing on an explicit start', () => {
    expect(workflowStatusChange(custom, ['atomic:queued'], 'start')).toBe(
      custom.doing,
    );

    for (const other of [
      undefined,
      [custom.doing],
      ['review'],
      [custom.complete],
      [custom.todo, 'review'],
    ]) {
      expect(workflowStatusChange(custom, other, 'start')).toBeUndefined();
    }
  });

  it('uses configured Complete, preserves other terminal states, and reopens to Todo', () => {
    expect(workflowStatusChange(custom, ['review'], 'done')).toBe(
      custom.complete,
    );
    expect(
      workflowStatusChange(custom, custom.terminal, 'done'),
    ).toBeUndefined();
    expect(workflowStatusChange(custom, custom.terminal, 'reopen')).toBe(
      custom.todo,
    );
  });

  it('does not repurpose the existing cross-client status vocabulary', () => {
    expect(parseTaskWorkflow(builtInTaskWorkflow)).toEqual(builtInTaskWorkflow);
    expect(
      parseTaskWorkflow({ ...builtInTaskWorkflow, complete: 'other' }),
    ).toBeUndefined();
  });
});
