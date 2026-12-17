import {
  Datatype,
  Property,
  Resource,
  useResources,
  isWorkflowComplete,
  type TaskWorkflow,
} from '@tomic/react';
import { useMemo } from 'react';
import { optionSubjects, useColumnConstraint } from '../useColumnConstraint.js';
import { useKanbanGroupBy } from '../Kanban/useKanbanGroupBy.js';
import {
  isClosedStatusTag,
  selectStatusModel,
  type IssueStatusModel,
} from './issueStatus.js';

/**
 * Resolves what the issue list reads open/closed from.
 *
 * A `view-group-by` that names a boolean column is taken as is: a read-only
 * import (a provider's checked flag) has nothing better to offer, and
 * adopting or creating a Status select next to it would be inventing state
 * the provider does not have. Otherwise the same resolution as the board:
 * the configured select property, the first select on the class, or a new
 * Status one for writers.
 */
export function useIssueStatus(
  tableClass: Resource,
  allColumns: Property[],
  viewGroupBy: string | undefined,
  setViewGroupBy: (property: string) => void,
  canWrite: boolean,
  workflow?: TaskWorkflow,
): {
  model: IssueStatusModel | undefined;
  status: 'resolving' | 'creating' | 'ready';
} {
  const booleanProp = useMemo(
    () =>
      allColumns.find(
        c =>
          !workflow &&
          c.subject === viewGroupBy &&
          c.datatype === Datatype.BOOLEAN,
      ),
    [allColumns, viewGroupBy, workflow],
  );

  const { groupBy, status } = useKanbanGroupBy(
    tableClass,
    allColumns,
    workflow?.status ?? viewGroupBy,
    setViewGroupBy,
    // Never create a Status select for a table whose view already says
    // "closed is this checkbox".
    canWrite && !booleanProp && !workflow,
  );

  const constraint = useColumnConstraint(
    booleanProp ? undefined : groupBy,
    tableClass.subject,
  );
  // The constraint object is rebuilt every render, so key on its options.
  const optionsKey = JSON.stringify(optionSubjects(constraint));
  const tagSubjects = useMemo(
    () => JSON.parse(optionsKey) as string[],
    [optionsKey],
  );
  const tagResources = useResources(tagSubjects);

  const model = useMemo<IssueStatusModel | undefined>(() => {
    if (workflow) {
      return {
        kind: 'select',
        property: workflow.status,
        openTag: workflow.todo,
        closedTag: workflow.complete,
        closedTags: new Set([
          workflow.complete,
          ...(workflow.terminal ?? []),
          ...tagSubjects.filter(tag => isWorkflowComplete(workflow, tag)),
        ]),
      };
    }

    if (booleanProp) return { kind: 'boolean', property: booleanProp.subject };
    if (!groupBy) return undefined;

    return selectStatusModel(
      groupBy,
      tagSubjects.map(subject => {
        // A tag's title is its shortname (`done`), or a name when it has one.
        const title = tagResources.get(subject)?.title ?? '';

        return { subject, title, closed: isClosedStatusTag(subject, title) };
      }),
    );
  }, [booleanProp, groupBy, tagSubjects, tagResources, workflow]);

  return { model, status: booleanProp || workflow ? 'ready' : status };
}
