import {
  Datatype,
  taskSchema,
  useCanWrite,
  useResource,
  useStore,
} from '@tomic/react';
import { useCallback, useContext, useMemo, useState } from 'react';
import {
  FaBolt,
  FaCalculator,
  FaCircleChevronDown,
  FaFile,
  FaHashtag,
  FaPlus,
  FaRepeat,
} from 'react-icons/fa6';
import {
  DIVIDER,
  DropdownMenu,
  DropdownItem,
} from '@tomic/resource-ui/components/Dropdown/index';
import { AutoOpenTrigger } from '@tomic/ui/components/Dropdown/AutoOpenTrigger';
import { buildDefaultTrigger } from '@tomic/resource-ui/components/Dropdown/DefaultTrigger';
import { Button } from '@tomic/ui/components/Button';
import type { DropdownTriggerComponent } from '@tomic/ui/components/Dropdown/DropdownTrigger';
import { hasTaskColumns } from './taskList.js';
import { NewPropertyDialog } from './PropertyForm/NewPropertyDialog.js';
import { TablePageContext } from './tablePageContext.js';
import {
  addExternalProperty,
  ExternalPropertyDialog,
} from './PropertyForm/ExternalPropertyDialog.js';
import { DerivedColumnDialog } from './DerivedColumnDialog.js';
import { RowActionDialog } from './RowActionDialog.js';
import { dataTypeIconMap } from '@tomic/resource-ui/helpers/iconMap';
import { FaCode } from 'react-icons/fa6';

const NewColumnTrigger = buildDefaultTrigger(<FaPlus />, () => 'Add column');

const LabeledNewColumnTrigger: DropdownTriggerComponent = ({
  onClick,
  menuId,
  isActive,
  ref,
  id,
}) => (
  <Button
    ghost
    id={id}
    aria-controls={menuId}
    aria-expanded={isActive}
    aria-haspopup='menu'
    onClick={onClick}
    ref={ref}
  >
    <FaPlus aria-hidden='true' />
    Add column
  </Button>
);

const TextIcon = dataTypeIconMap.get(Datatype.STRING)!;
const NumberIcon = dataTypeIconMap.get(Datatype.INTEGER)!;
const DateIcon = dataTypeIconMap.get(Datatype.DATE)!;
const CheckboxIcon = dataTypeIconMap.get(Datatype.BOOLEAN)!;
const SelectIcon = FaCircleChevronDown;
const FileIcon = FaFile;
const RelationIcon = dataTypeIconMap.get(Datatype.ATOMIC_URL)!;
const LocalizedTextIcon = dataTypeIconMap.get(Datatype.LOCALIZEDTEXT)!;

export const NewColumnButton: React.FC<{
  showLabel?: boolean;
  allowRowActions?: boolean;
  external?: boolean;
  anchorPoint?: { x: number; y: number };
  onCloseMenu?(): void;
}> = ({
  showLabel = false,
  allowRowActions = true,
  external,
  anchorPoint,
  onCloseMenu,
}) => {
  const [showDialog, setShowDialog] = useState(false);
  const [showExternalDialog, setShowExternalDialog] = useState(false);
  const [showDerivedDialog, setShowDerivedDialog] = useState(false);
  const [showActionDialog, setShowActionDialog] = useState(false);
  const [selectedCategory, setSelectedCategory] = useState<string>();

  const {
    tableClassSubject,
    showColumn,
    classProperties,
    addDerivedColumn,
    addRowAction,
  } = useContext(TablePageContext);
  const tableClassResource = useResource(tableClassSubject);
  const store = useStore();
  const canAddRepeat =
    hasTaskColumns(classProperties) &&
    !classProperties.some(
      column => column.subject === taskSchema.properties.repeat,
    );

  const canWrite = useCanWrite(tableClassResource);

  const openDialog = useCallback(
    (category: string) => () => {
      setSelectedCategory(category);
      setShowDialog(true);
    },
    [],
  );

  const items = useMemo((): DropdownItem[] => {
    return [
      {
        id: 'text',
        label: 'Text',
        onClick: openDialog('text'),
        icon: <TextIcon />,
      },
      {
        id: 'number',
        label: 'Number',
        onClick: openDialog('number'),
        icon: <NumberIcon />,
      },
      {
        id: 'date',
        label: 'Date',
        onClick: openDialog('date'),
        icon: <DateIcon />,
      },
      {
        id: 'checkbox',
        label: 'Checkbox',
        onClick: openDialog('checkbox'),
        icon: <CheckboxIcon />,
      },
      {
        id: 'select',
        label: 'Select',
        onClick: openDialog('select'),
        icon: <SelectIcon />,
      },
      {
        id: 'file',
        label: 'File',
        onClick: openDialog('file'),
        icon: <FileIcon />,
      },
      {
        id: 'json',
        label: 'JSON',
        onClick: openDialog('json'),
        icon: <FaCode />,
      },
      {
        id: 'localizedText',
        label: 'Localized Text',
        onClick: openDialog('localizedText'),
        icon: <LocalizedTextIcon />,
      },
      {
        id: 'relation',
        label: 'Relation',
        onClick: openDialog('relation'),
        icon: <RelationIcon />,
      },
      DIVIDER,
      {
        id: 'computed',
        label: 'Computed',
        onClick: () => setShowDerivedDialog(true),
        icon: <FaCalculator />,
      },
      ...(allowRowActions
        ? [
            {
              id: 'action',
              label: 'Action',
              helper: 'A button on every row: "Watered", "Mark done", "+1".',
              onClick: () => setShowActionDialog(true),
              icon: <FaBolt />,
            },
          ]
        : []),
      ...(canAddRepeat
        ? [
            {
              id: 'repeat',
              label: 'Repeat',
              icon: <FaRepeat />,
              onClick: () => {
                const property = taskSchema.properties.repeat;
                void addExternalProperty(tableClassResource, property)
                  .then(() => showColumn(property))
                  .catch(error => store.notifyError(error));
              },
            },
          ]
        : []),
      {
        id: 'external',
        label: 'External Property',
        onClick: () => setShowExternalDialog(true),
        icon: <FaHashtag />,
      },
    ];
  }, [
    openDialog,
    allowRowActions,
    canAddRepeat,
    tableClassResource,
    showColumn,
    store,
  ]);

  if (!canWrite) {
    return null;
  }

  return (
    <>
      {(!external || anchorPoint) && (
        <DropdownMenu
          Trigger={
            external
              ? AutoOpenTrigger
              : showLabel
                ? LabeledNewColumnTrigger
                : NewColumnTrigger
          }
          anchorPoint={anchorPoint}
          bindActive={
            external ? active => !active && onCloseMenu?.() : undefined
          }
          items={items}
        />
      )}
      <NewPropertyDialog
        showDialog={showDialog}
        tableClassResource={tableClassResource}
        selectedCategory={selectedCategory}
        bindShow={setShowDialog}
        // A view with an explicit column list treats anything absent from it as
        // hidden, so without this a column you just made never appears.
        onCreated={showColumn}
      />
      <ExternalPropertyDialog
        open={showExternalDialog}
        tableClassResource={tableClassResource}
        bindShow={setShowExternalDialog}
        onCreated={showColumn}
      />
      {/* Computed columns are view config, not properties on the class — so
       *  this one writes to the active view rather than creating anything. */}
      <DerivedColumnDialog
        open={showDerivedDialog}
        bindShow={setShowDerivedDialog}
        classProperties={classProperties}
        onSave={addDerivedColumn}
      />
      {/* An action is view config too: it writes a button onto the active view
       *  rather than adding anything to the class. Mounted only while open, so
       *  its fields cannot be confused with an action column's edit dialog. */}
      {showActionDialog && (
        <RowActionDialog
          open
          bindShow={setShowActionDialog}
          classProperties={classProperties}
          onSave={addRowAction}
        />
      )}
    </>
  );
};
