import { useTableFormColumns } from '@tomic/resource-ui/chunks/FormBuilder/useTableFormColumns';
import { useFormQuestions } from './useFormQuestions';
import toast from 'react-hot-toast';
import { Resource, forms, useArray, useResource, useStore } from '@tomic/react';
import { useEffect, useRef, useState, type JSX, type RefObject } from 'react';
import { styled } from 'styled-components';
import { Column } from '@tomic/ui/components/Row';
import { AddFieldMenu } from './AddFieldMenu';
import { FieldRow } from './FieldRow';
import { ReorderableList } from './ReorderableList';
import { useFormFieldPropertySync } from './useFormFieldPropertySync';
import { FIELD_TYPE_META, type AddableFieldType } from './fieldTypes';

interface FieldListProps {
  labelRef: RefObject<HTMLInputElement | null>;
  dataClassSubject: string;
  form: Resource;
  ownsSchema: boolean;
  tableSubject?: string;
  pageSubject: string;
  selectedField: string | undefined;
  onSelectField: (subject: string | undefined) => void;
}

export function FieldList({
  labelRef,
  dataClassSubject,
  form,
  ownsSchema,
  tableSubject,
  pageSubject,
  selectedField,
  onSelectField,
}: FieldListProps): JSX.Element {
  const store = useStore();
  const page = useResource(pageSubject);
  const [fields, setFields] = useArray(page, forms.properties.formFields, {
    commit: true,
  });

  const { createField, deleteField } = useFormFieldPropertySync(
    dataClassSubject,
    ownsSchema,
  );

  const { columns } = useTableFormColumns(dataClassSubject);
  const questions = useFormQuestions(form);
  const unused = columns.filter(
    p => !questions.some(q => q.mapsTo === p.subject),
  );

  const [adding, setAdding] = useState(false);
  const addingRef = useRef(false);
  const menuRef = useRef<HTMLFieldSetElement>(null);
  const pendingFocus = useRef<HTMLElement | undefined>(undefined);

  const newField = useRef<string | undefined>(undefined);

  // The settings panel is a sibling. Wait until its new input ref is attached.
  useEffect(() => {
    if (adding) return;
    const target = pendingFocus.current;
    pendingFocus.current = undefined;

    const created = newField.current;
    newField.current = undefined;
    const active = document.activeElement;
    if (active !== document.body && !menuRef.current?.contains(active)) return;

    if (created && created === selectedField && labelRef.current) {
      labelRef.current.focus();
      labelRef.current.select();
    } else if (target?.isConnected) {
      // A refused save or a layout block without a label returns to Add.
      target.focus();
    }
  }, [adding, labelRef, selectedField]);

  const handleAdd = async (
    type: AddableFieldType,
    existingProperty?: Resource,
  ) => {
    // Publishing the row precedes the final page save. Do not start a second
    // read-modify-write while that first addition is still being persisted.
    if (addingRef.current) return;
    const focused = document.activeElement;
    pendingFocus.current =
      focused instanceof HTMLElement && menuRef.current?.contains(focused)
        ? focused
        : undefined;
    addingRef.current = true;
    setAdding(true);

    try {
      const field = await createField(page, {
        type,
        existingProperty,
        label: FIELD_TYPE_META[type].label,
      });
      // Don't replace a settings panel the user moved to during the save.
      const active = document.activeElement;

      if (
        menuRef.current &&
        (active === document.body || menuRef.current.contains(active))
      ) {
        newField.current = field.subject;
        onSelectField(field.subject);
      }
    } catch (error) {
      toast.error((error as Error).message);
    }

    addingRef.current = false;
    setAdding(false);
  };

  const handleDelete = async (subject: string) => {
    const field = await store.getResource(subject);
    await deleteField(page, field);

    if (selectedField === subject) {
      onSelectField(undefined);
    }
  };

  return (
    <Column gap='0.75rem'>
      <ReorderableList
        subjects={fields}
        onReorder={setFields}
        renderItem={subject => (
          <FieldRow
            subject={subject}
            selected={subject === selectedField}
            onSelect={() => onSelectField(subject)}
            onDelete={() => handleDelete(subject)}
          />
        )}
      />
      <MenuWrapper ref={menuRef} disabled={adding} aria-busy={adding}>
        <AddFieldMenu
          onAdd={handleAdd}
          columns={ownsSchema ? undefined : unused}
          tableSubject={tableSubject}
        />
      </MenuWrapper>
    </Column>
  );
}

const MenuWrapper = styled.fieldset`
  align-self: flex-start;
  border: 0;
  padding: 0;
  margin: 0;
  min-width: 0;
`;
