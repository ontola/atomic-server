import {
  commits,
  Datatype,
  JSONValue,
  Property,
  useResource,
  useStore,
  useValue,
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
  [Datatype.DATE, /^.$/u],
  [Datatype.INTEGER, integerSeed],
  [Datatype.FLOAT, floatSeed],
]);

/**
 * Datatypes whose editor cannot start from a typed character at all, so the
 * character is dropped and the editor opens on the stored value. A timestamp
 * editor is a native date-and-time picker: a lone digit is not a time (#1825).
 */
const unseededDatatypes = new Set<string>([Datatype.TIMESTAMP]);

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

export function TableCell({
  columnIndex,
  rowIndex,
  subject,
  property,
  languageTag,
  onFirstContent,
}: TableCellProps): JSX.Element {
  const resource = useResource(subject);
  const { contentLanguage } = useSettings();
  const { setActiveCell } = useTableEditorContext();
  const { addItemsToHistoryStack } = useContext(TablePageContext);
  const calendarRow = useContext(TableCalendarRowContext);
  const { openResourceMenu } = useResourceContextMenu();
  const store = useStore();
  const row = resource.__internalObject;
  // The cell renders its value directly. Other save-status subscribers still
  // observe this scheduler, including the page's pending-changes indicator.
  const scheduler = useMemo(
    () => store.createSaveScheduler(row, { onError: emptyFunc }),
    [store, row],
  );
  const [value, setValue] = useValue(resource, property.subject, valueOpts);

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

  useLayoutEffect(() => {
    editing.current = isEditing;

    if (isEditing) {
      return () => {
        editing.current = false;
        void scheduler.flush();
      };
    }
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
      if (!createdAt) {
        await setCreatedAt(Date.now());
      }

      addItemsToHistoryStack(
        createValueChangedHistoryItem(resource, property.subject),
      );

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
        // Validation or createdAt can finish after the editor has already closed.
        if (!editing.current) void scheduler.flush();
      }
    },
    [
      setValue,
      setCreatedAt,
      createdAt,
      resource,
      property.subject,
      scheduler,
      onFirstContent,
      addItemsToHistoryStack,
      dataType,
      languageTag,
      contentLanguage,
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

      if (unseededDatatypes.has(dataType)) {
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

  // Leaving edit mode drops both seeds regardless.
  useEffect(() => {
    if (!isEditing && pendingValue !== undefined) {
      setPendingValue(undefined);
    }

    if (!isEditing && seed !== undefined) {
      setSeed(undefined);
    }
  }, [isEditing, pendingValue, seed]);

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
      {isEditing ? (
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
      {remoteAgents && remoteAgents.length > 0 && (
        <RemoteCellPresence agents={remoteAgents} />
      )}
    </Cell>
  );
}
