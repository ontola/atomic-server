import { useTableFormColumns } from '@tomic/resource-ui/chunks/FormBuilder/useTableFormColumns';
import { useFormQuestions } from './useFormQuestions';
import toast from 'react-hot-toast';
import { Resource, forms, useArray, useResource, useStore } from '@tomic/react';
import { useLayoutEffect, useRef, useState, type JSX } from 'react';
import { styled } from 'styled-components';
import { Column } from '@tomic/ui/components/Row';
import { AddFieldMenu } from './AddFieldMenu';
import { FieldRow } from './FieldRow';
import { ReorderableList } from './ReorderableList';
import { useFormFieldPropertySync } from './useFormFieldPropertySync';
import { FIELD_TYPE_META, type AddableFieldType } from './fieldTypes';

interface FieldListProps {
  dataClassSubject: string;
  form: Resource;
  ownsSchema: boolean;
  tableSubject?: string;
  pageSubject: string;
  selectedField: string | undefined;
  onSelectField: (subject: string | undefined) => void;
}

export function FieldList({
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

  useLayoutEffect(() => {
    if (adding) return;
    const target = pendingFocus.current;
    pendingFocus.current = undefined;

    // Disabling a focused trigger blurs it. Restore only abandoned focus;
    // another field or control the person chose must keep its focus.
    if (document.activeElement === document.body && target?.isConnected) {
      target.focus();
    }
  }, [adding]);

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
      onSelectField(field.subject);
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
