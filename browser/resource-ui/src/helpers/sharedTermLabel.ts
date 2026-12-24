import {
  commits,
  contactSchema,
  core,
  moneySchema,
  pipelineSchema,
  server,
  taskSchema,
  workSchema,
} from '@tomic/react';

/**
 * The label of a column or option of the shared vocabularies (`task/v1` and the
 * like), in the language of the app. Those are the same resource for everybody,
 * so their stored name can only be in one language. Undefined for anything else:
 * what somebody made keeps the name they gave it.
 */
export function sharedTermLabel(subject: string): string | undefined {
  switch (subject) {
    // Has no name of its own, and heads the first column of every table.
    case core.properties.name:
      return 'Name';
    case commits.properties.createdAt:
      return 'Created at';
    case server.properties.createdBy:
      return 'Created by';
    case taskSchema.properties.status:
      return 'Status';
    case taskSchema.properties.body:
      return 'Description';
    case taskSchema.properties.assignee:
      return 'Assignee';
    case taskSchema.properties.assignees:
      return 'Assignees';
    case taskSchema.properties.dueDate:
      return 'Due date';
    case taskSchema.properties.completedAt:
      return 'Completed at';
    case taskSchema.properties.repeat:
      return 'Repeat';
    case taskSchema.tags.Todo:
      return 'Todo';
    case taskSchema.tags.Doing:
      return 'Doing';
    case taskSchema.tags.Blocked:
      return 'Blocked';
    case taskSchema.tags.Done:
      return 'Done';
    case taskSchema.intervals.daily:
      return 'Daily';
    case taskSchema.intervals.weekly:
      return 'Weekly';
    case taskSchema.intervals.monthly:
      return 'Monthly';
    case taskSchema.intervals.quarterly:
      return 'Quarterly';
    case taskSchema.intervals.yearly:
      return 'Yearly';
    case workSchema.properties.start:
      // @wc-context: moment
      return 'Start';
    case workSchema.properties.end:
      // @wc-context: moment
      return 'End';
    case workSchema.properties.project:
      return 'Project';
    case workSchema.properties.person:
      return 'Person';
    case workSchema.properties.billable:
      return 'Billable';
    case contactSchema.properties.company:
      return 'Company';
    case contactSchema.properties.email:
      return 'Email';
    case pipelineSchema.properties.stage:
      return 'Stage';
    case moneySchema.properties.amount:
      // @wc-context: money
      return 'Amount';
    default:
      return undefined;
  }
}
