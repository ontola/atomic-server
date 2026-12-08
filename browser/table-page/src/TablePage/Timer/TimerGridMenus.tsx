import { useCallback, useContext } from 'react';
import { unknownSubject, useCanWrite, useResource } from '@tomic/react';
import type { FramePoint } from '@tomic/resource-ui/collectionView';
import { BreakdownDialog } from '../BreakdownDialog.js';
import { DerivedColumnHeading } from '../DerivedColumnHeading.js';
import { NewColumnButton } from '../NewColumnButton.js';
import { RowActionHeading } from '../RowActionHeading.js';
import { TableHeadingMenu } from '../TableHeadingMenu.js';
import { TablePageContext } from '../tablePageContext.js';
import type { TableColumn } from '../useTableColumns.js';

/** Mount the native menus and dialogs in the host so they can open beyond the frame. */
export function TimerGridMenus({
  menu,
  columns,
  closeMenu,
}: {
  menu?: { key: string; point?: FramePoint };
  columns: TableColumn[];
  closeMenu(): void;
}) {
  const context = useContext(TablePageContext);
  const column = columns.find(candidate => candidate.key === menu?.key);
  const property = useResource(column?.property?.subject ?? unknownSubject);
  const tableClass = useResource(context.tableClassSubject);
  const canWriteClass = useCanWrite(tableClass);
  const bindBreakdown = useCallback(
    (show: boolean) => {
      if (!show) closeMenu();
    },
    [closeMenu],
  );
  const externalMenu = { point: menu?.point, close: closeMenu };

  return (
    <>
      <NewColumnButton
        external
        anchorPoint={menu?.key === 'add' ? menu.point : undefined}
        onCloseMenu={closeMenu}
      />
      {column?.property && (
        <TableHeadingMenu
          key={column.property.subject}
          resource={property}
          externalPoint={menu?.point}
          onCloseExternalMenu={closeMenu}
        />
      )}
      {column?.derived && canWriteClass && (
        <DerivedColumnHeading
          key={column.key}
          spec={column.derived}
          externalMenu={externalMenu}
          readOnly={false}
        />
      )}
      {column?.rowAction && canWriteClass && (
        <RowActionHeading
          key={column.key}
          spec={column.rowAction}
          externalMenu={externalMenu}
          readOnly={false}
        />
      )}
      {menu?.key === 'breakdown' && menu.point && (
        <BreakdownDialog
          open
          bindShow={bindBreakdown}
          classProperties={context.classProperties}
          groupByColumn={context.breakdownColumn}
          granularity={context.breakdownGranularity}
          onSave={context.setBreakdown}
        />
      )}
    </>
  );
}
