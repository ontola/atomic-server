import { styled } from 'styled-components';
import {
  commits,
  core,
  Datatype,
  JSONValue,
  Property,
  taskSchema,
  useResource,
  useStore,
  useValue,
  getEffectiveConstraint,
} from '@tomic/react';
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import toast from 'react-hot-toast';
import { Cell } from '@tomic/resource-ui/chunks/TableEditor/index';
import { CellAlign } from '@tomic/table';
import { CursorMode, useTableEditorContext } from '@tomic/table';
import {
  appendStringToType,
  dataTypeAlignmentMap,
  dataTypeCellMap,
} from './dataTypeMaps.js';
import { StringCell } from './EditorCells/StringCell.js';
import { floatSeed, integerSeed } from './EditorCells/numberInput.js';
import { TablePageContext } from './tablePageContext.js';
import { useColumnLabel } from './helpers/useColumnLabel.js';
import { createValueChangedHistoryItem } from './helpers/useTableHistory.js';
import { useResourceContextMenu } from '@tomic/resource-ui/components/ResourceContextMenu/ResourceContextMenuContext';
import { RemoteCellPresence, TablePresenceContext } from './TablePresence.js';
import { useSettings } from '@tomic/resource-ui/ResourceUIHost';
import { hasUserContent, isUnsavedDraft } from './draftRow.js';
import { TableCalendarRowContext } from './Calendar/useTableCalendarRow.js';
import { rangeProblem } from './useColumnConstraint.js';
import { useTaskDue } from '@tomic/resource-ui/hooks/useTaskDone';
import { SubtaskCount } from '@tomic/resource-ui/components/SubtaskCount';
import { RepeatSummaryCell } from './Calendar/RepeatSummaryCell.js';

interface TableCellProps {
  columnIndex: number;
  rowIndex: number;
  subject: string;
  property: Property;
  /** When set, this cell shows a single language of a LocalizedText property
   * (a split-by-language column). */
  languageTag?: string;
  /** Called on every edit; the row uses it to spawn a trailing placeholder the
   * first time a virtual new row gains content (no-op for existing rows). */
  onFirstContent?: () => void;
}

const SAVE_DEBOUNCE_TIME = 200;

/**
 * Datatypes whose editor reads typed text and stores a value only when it is
 * committed, with the characters it may start from. Typing on such a selected
 * cell seeds the editor with an accepted character instead of writing it as a
 * value (#1822, #1825). Any other character opens the editor on what is stored
 * and is dropped: a letter is not the start of a number.
 */
const textSeededDatatypes = new Map<string, RegExp>([
  [Datatype.DATE, /^\d$/],
  [Datatype.TIMESTAMP, /^\d$/],
  [Datatype.INTEGER, integerSeed],
  [Datatype.FLOAT, floatSeed],
]);

function useIsEditing(row: number, column: number) {
  const { cursorMode, selectedColumn, selectedRow } = useTableEditorContext();

  const isEditing =
    cursorMode === CursorMode.Edit &&
    selectedColumn === column &&
    selectedRow === row;

  return isEditing;
}

const valueOpts = {
  commitDebounce: 0,
  commit: false,
  validate: false,
};

const emptyFunc = () => undefined;

export function TableCell(props: TableCellProps): JSX.Element {
  return props.property.subject === taskSchema.properties.dueDate ? (
    <DueCell {...props} />
  ) : (
    <ValueCell {...props} />
  );
}

/** A repeating task shows when it is due now, and an edit changes its
 * schedule. */
function DueCell(props: TableCellProps): JSX.Element {
  const deadline = useTaskDue(useResource(props.subject));

  return <ValueCell {...props} deadline={deadline} />;
}

function ValueCell({
  deadline,
  columnIndex,
  rowIndex,
  subject,
  property,
  languageTag,
  onFirstContent,
}: TableCellProps & {
  deadline?: ReturnType<typeof useTaskDue>;
}): JSX.Element {
  const resource = useResource(subject);
  const { contentLanguage } = useSettings();
  const { setActiveCell } = useTableEditorContext();
  const { addItemsToHistoryStack, tableClassSubject } =
    useContext(TablePageContext);
  const calendarRow = useContext(TableCalendarRowContext);
  const { openResourceMenu } = useResourceContextMenu();
  const store = useStore();
  const row = resource.__internalObject;
  // An empty error handler, so an invalid value doesn't spam the user with
  // error popups. Local-first: a save ends at the durable local write and the
  // outbox delivers it, so closing the editor never waits for the server.
  const scheduler = useMemo(
    () =>
      store.createSaveScheduler(row, { onError: emptyFunc, localFirst: true }),
    [store, row],
  );
  useEffect(
    () => () => {
      void scheduler.flush();
    },
    [scheduler],
  );
  const target = deadline?.property ?? property.subject;
  const [stored, setValue] = useValue(resource, target, valueOpts);
  const value = deadline ? deadline.due : stored;
  const readOnly = !!deadline && !deadline.property;

  const [createdAt, setCreatedAt] = useValue(
    resource,
    commits.properties.createdAt,
    { commit: false, commitDebounce: 0 },
  );

  // Remote sessions whose active cell this is. Match on the resource's own
  // (normalized) subject: that is what peers announce.
  const remoteAgents = useContext(TablePresenceContext)
    .rows.get(resource.subject)
    ?.filter(p => p.column === property.subject)
    .map(p => p.agent);

  const dataType = property.datatype;
  const isEditing = useIsEditing(rowIndex, columnIndex);
  const editing = useRef(isEditing);

  // Leaving the editor (Enter, Escape, another cell) ends the edit: save it
  // now instead of when the typing debounce fires.
  useLayoutEffect(() => {
    editing.current = isEditing;

    if (!isEditing) return;

    return () => {
      editing.current = false;
      void scheduler.flush();
    };
  }, [isEditing, scheduler]);
  // Announced to screen readers with every cell, so it should be the label
  // the column heading shows rather than the property's identifier.
  const propertyLabel = useColumnLabel(property);

  const Editor = useMemo(
    () => dataTypeCellMap.get(dataType) ?? StringCell,
    [dataType],
  );

  const alignment = dataTypeAlignmentMap.get(dataType) ?? CellAlign.Start;

  const onChange = useCallback(
    async (v: JSONValue) => {
      if (readOnly) return;

      if (typeof v === 'number') {
        const problem = rangeProblem(
          getEffectiveConstraint(
            store,
            // An unsaved row may not list the table's class yet.
            [...resource.getClasses(), tableClassSubject].filter(c => !!c),
            property.subject,
          ),
          v,
        );

        if (problem) {
          toast.error(`${propertyLabel}: ${problem}`);

          return;
        }
      }

      if (!createdAt) {
        await setCreatedAt(Date.now());
      }

      addItemsToHistoryStack(createValueChangedHistoryItem(resource, target));

      let nextValue = v;

      if (dataType === Datatype.LOCALIZEDTEXT) {
        // A cell edits one locale, even though its editor supplies a whole
        // map. Another language may have changed since that editor rendered
        // or while we awaited createdAt above. Merge only this locale into
        // the live map immediately before setValue, which writes synchronously.
        const latest = resource.get(property.subject);
        const translations =
          latest && typeof latest === 'object' && !Array.isArray(latest)
            ? { ...(latest as Record<string, JSONValue>) }
            : {};
        const tag = languageTag ?? contentLanguage;
        const translation =
          v && typeof v === 'object' && !Array.isArray(v) ? v[tag] : undefined;

        if (translation === undefined) {
          delete translations[tag];
        } else {
          translations[tag] = translation;
        }

        nextValue = translations;
      }

      await setValue(nextValue);

      // A draft row stays purely local (the Loro dirty subscriber skips
      // resources that are still `new`, so it never auto-drains) and is
      // materialized when the user moves off it (`useMaterializeWhenDeselected`).
      // NOT persisting per-keystroke is what keeps rapid row entry stable — no
      // save → re-fetch → remount churn reaches the cell mid-typing. Existing
      // rows still persist as you type. Instead of a save spawning the next
      // empty row (the old mechanism), the virtual row spawns it directly on
      // first content via `onFirstContent`.
      if (isUnsavedDraft(resource)) {
        onFirstContent?.();
      } else {
        scheduler.schedule(SAVE_DEBOUNCE_TIME);
        // A change made outside the editor (a toggle), or one that finished
        // after the editor closed, has no exit to wait for.
        if (!editing.current) void scheduler.flush();
      }
    },
    [
      setValue,
      setCreatedAt,
      createdAt,
      resource,
      property.subject,
      target,
      readOnly,
      scheduler,
      onFirstContent,
      addItemsToHistoryStack,
      dataType,
      languageTag,
      contentLanguage,
      propertyLabel,
      store,
      tableClassSubject,
    ],
  );

  const handleContextMenu = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      // While editing, keep the native menu (copy/paste in the input). A
      // draft row isn't saved yet, so the menu no-ops there.
      if (isEditing) {
        return;
      }

      openResourceMenu(subject, e);
    },
    [isEditing, openResourceMenu, subject],
  );

  // The character that opened edit mode, held until the resource catches up.
  //
  // Typing in Visual mode emits the character AND flips to Edit mode in the
  // same handler, but writing the character is async (`setValue` awaits
  // `resource.set`). The editor therefore mounted on the next render with the
  // value as it was BEFORE the keystroke — empty — and the rest of what you
  // typed replaced it, silently eating the first character. Seeding the editor
  // from this synchronous state closes that window; under load (where the write
  // is slower) it was losing the character most of the time.
  const [pendingValue, setPendingValue] = useState<JSONValue | undefined>();
  // The same character for an editor that takes it as text (see
  // `textSeededDatatypes`): only the editor stores anything, on commit.
  const [seed, setSeed] = useState<string | undefined>();

  const handleEnterEditModeWithCharacter = useCallback(
    (key: string) => {
      // A LocalizedText cell replaces only its own language — spreading the
      // existing map keeps the other languages. `appendStringToType` starts
      // from `undefined` (spreadsheet type-over semantics), which for a map
      // value would wipe every language, not just the edited one.
      if (dataType === Datatype.LOCALIZEDTEXT) {
        const latest = resource.get(property.subject);
        const map =
          latest && typeof latest === 'object' && !Array.isArray(latest)
            ? (latest as Record<string, string>)
            : {};
        const next = { ...map, [languageTag ?? contentLanguage]: key };
        setPendingValue(next);
        onChange(next);

        return;
      }

      // A date is typed as text (`2/10/2026`), a number as `-2.5`, so the
      // first character is not a value yet. Hand it to the editor to start
      // from, and store nothing until the editor commits a whole value.
      const seedAccepts = textSeededDatatypes.get(dataType);

      if (seedAccepts) {
        if (seedAccepts.test(key)) {
          setSeed(key);
        }

        return;
      }

      const next = appendStringToType(undefined, key, dataType);

      // The character is not a value of this type. Writing `undefined` would
      // clear the cell, so just open the editor on what is stored.
      if (next === undefined) {
        return;
      }

      setPendingValue(next);
      onChange(next);
    },
    [
      onChange,
      dataType,
      resource,
      property.subject,
      languageTag,
      contentLanguage,
    ],
  );

  // The editor's own edits hand control straight back to the resource —
  // waiting for `value` to equal the seed would never fire, since the next
  // keystroke makes it "ro" while the seed is still "r", freezing the editor
  // on the first character.
  const handleEditorChange = useCallback(
    (v: JSONValue) => {
      setPendingValue(undefined);

      return onChange(v);
    },
    [onChange],
  );

  // Drop both seeds before rendering the next edit, even on a quick return.
  if (!isEditing && (pendingValue !== undefined || seed !== undefined)) {
    setPendingValue(undefined);
    setSeed(undefined);
  }

  const handleEditNextRow = useCallback(() => {
    // Advance to the next row. The trailing empty row to move into already
    // exists — a virtual row spawns its successor via `onFirstContent` the
    // moment it gains content — so this is pure navigation, no spawning here.
    //
    // Only advance if this row has real content (a fresh row has only what
    // creating it wrote) — avoids hopping off an empty row on a stray Enter. Read the
    // count FRESH from the resource, not a render-time snapshot: the keystroke
    // just typed updates the resource synchronously, but the cell's rerender
    // lags under load, so a stale closure would skip the advance — piling the
    // next value onto the same cell.
    if (hasUserContent(resource)) {
      setActiveCell(rowIndex + 1, columnIndex);
    }
  }, [setActiveCell, rowIndex, columnIndex, resource]);

  const display = (
    <Editor.Display
      value={value}
      onChange={onChange}
      property={property.subject}
      languageTag={languageTag}
    />
  );

  return (
    <Cell
      rowIndex={rowIndex}
      columnIndex={columnIndex}
      align={alignment}
      ariaDescription={`${propertyLabel}, row ${rowIndex + 1}`}
      onEnterEditModeWithCharacter={handleEnterEditModeWithCharacter}
      onEditNextRow={handleEditNextRow}
      onContextMenu={handleContextMenu}
    >
      {isEditing && !readOnly ? (
        <Editor.Edit
          value={pendingValue ?? value}
          onChange={handleEditorChange}
          property={property.subject}
          resource={resource}
          languageTag={languageTag}
          seed={seed}
        />
      ) : calendarRow?.recurrenceProp?.subject === property.subject ? (
        // The recurrence column reads as the Repeat field's summary, not as
        // JSON. Editing it still opens the JSON editor.
        <RepeatSummaryCell
          resource={resource}
          calendar={calendarRow}
          fallback={display}
        />
      ) : (
        display
      )}
      {!isEditing && property.subject === core.properties.name && (
        <NameCount resource={resource} />
      )}
      {remoteAgents && remoteAgents.length > 0 && (
        <RemoteCellPresence agents={remoteAgents} />
      )}
    </Cell>
  );
}

const NameCount = styled(SubtaskCount)`
  margin-inline-start: 0.6rem;
`;
