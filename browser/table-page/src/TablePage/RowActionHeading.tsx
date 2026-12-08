import { useContext, type JSX } from 'react';
import { FaEllipsisVertical } from 'react-icons/fa6';
import { buildDefaultTrigger } from '@tomic/resource-ui/components/Dropdown/DefaultTrigger';
import type { DraggableAttributes } from '@dnd-kit/core';
import type { SyntheticListenerMap } from '@dnd-kit/core/dist/hooks/utilities';
import { TablePageContext } from './tablePageContext.js';
import { RowActionDialog } from './RowActionDialog.js';
import { ROW_ACTION_GENERATORS, type RowActionSpec } from './rowActions.js';
import {
  ColumnSpecHeading,
  type ColumnSpecHeadingProps,
} from './ColumnSpecHeading.js';

const Trigger = buildDefaultTrigger(
  <FaEllipsisVertical />,
  () => 'Edit action',
);

/**
 * Heading of an action column: its label plus the menu that edits or removes it.
 * Nothing here sorts or filters — the column holds buttons, not values — but it
 * drags like any other, because where it sits is the view's column order.
 */
export function RowActionHeading({
  spec,
  readOnly,
  dragListeners,
  dragAttributes,
  externalMenu,
}: {
  spec: RowActionSpec;
  readOnly: boolean;
  dragListeners?: SyntheticListenerMap;
  dragAttributes?: DraggableAttributes;
  externalMenu?: ColumnSpecHeadingProps['externalMenu'];
}): JSX.Element {
  const { classProperties, updateRowAction, removeRowAction } =
    useContext(TablePageContext);

  return (
    <ColumnSpecHeading
      spec={spec}
      externalMenu={externalMenu}
      readOnly={readOnly}
      dragListeners={dragListeners}
      dragAttributes={dragAttributes}
      generatorTitle={ROW_ACTION_GENERATORS[spec.kind]?.title}
      Trigger={Trigger}
      removeTitle='Remove action'
      removeBody={
        <p>
          Remove the {spec.label} button from this view. Nothing already
          recorded by pressing it is affected — add it back any time.
        </p>
      }
      onRemove={() => removeRowAction(spec.id)}
      renderEditDialog={({ bindShow }) => (
        <RowActionDialog
          open
          bindShow={bindShow}
          classProperties={classProperties}
          editing={spec}
          onSave={updateRowAction}
        />
      )}
    />
  );
}
