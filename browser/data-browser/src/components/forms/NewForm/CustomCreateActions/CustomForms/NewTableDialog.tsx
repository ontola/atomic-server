import { instantiateTableTemplate } from '../../../../../chunks/Templates/instantiateTable';
import { dataBrowser, core, useStore, type Resource } from '@tomic/react';
import React, {
  useState,
  useCallback,
  useEffect,
  useId,
  useRef,
  FormEvent,
  FC,
} from 'react';
import { styled } from 'styled-components';
import { useSettings } from '../../../../../helpers/AppSettings';
import { BetaBadge } from '../../../../BetaBadge';
import { Button } from '@tomic/ui/components/Button';
import { Row } from '@tomic/ui/components/Row';
import {
  useDialog,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
} from '../../../../Dialog';
import Field from '../../../Field';
import {
  InputWrapper,
  InputStyled,
  InlineErrMessage,
} from '@tomic/ui/components/forms/InputStyles';
import type { CustomResourceDialogProps } from '../../useNewResourceUI';
import { singularize } from '../../../../../helpers/singularize';
import { useSaveAndNavigate } from '../../../../../hooks/useCreateAndNavigate';
import { ResourceSelector } from '../../../ResourceSelector';
import { Checkbox, CheckboxLabel } from '@tomic/ui/components/forms/Checkbox';
import { useAddToOntology } from '../../../../../hooks/useAddToOntology';
import {
  TABLE_TEMPLATES,
  type TableTemplate,
} from '@tomic/table-page/TablePage/tableTemplates';
import {
  createRowClass,
  resolveOntologyParent,
  rowClassNaming,
} from '@tomic/table-page/TablePage/createTableFromSpec';
import { useNavigateWithTransition } from '../../../../../hooks/useNavigateWithTransition';
import { constructOpenURL } from '../../../../../helpers/navigation';

interface NewTableDialogProps extends CustomResourceDialogProps {
  initialExistingClass?: string;
}

interface BlankTableDraft {
  rowClass?: Resource;
  registered: boolean;
  table?: Resource;
}

function revealSaveError(element: HTMLSpanElement | null) {
  element?.scrollIntoView?.({ block: 'nearest' });
}

/** Carry corrections into the same resource when the first save failed. */
async function updateDraft(resource: Resource, fields: Record<string, string>) {
  for (const [property, value] of Object.entries(fields)) {
    if (resource.get(property) !== value) {
      await resource.set(property, value);
    }
  }
}

/** The name a table gets when the user doesn't type one: the template's title. */
const defaultNameFor = (template: TableTemplate): string =>
  template.spec ? template.title : 'Table';

/**
 * Suggests what a single row should be called: the template's own row name
 * while the table name is still the template default ("Issue Tracker" →
 * "Issue"), else the singular of the typed name ("Employees" → "Employee").
 */
const suggestRowName = (tableName: string, template: TableTemplate): string =>
  tableName.trim() === defaultNameFor(template)
    ? template.rowName
    : singularize(tableName) || template.rowName;

export const NewTableDialog: FC<NewTableDialogProps> = ({
  parent,
  initialExistingClass,
  initialTemplateId,
  onClose,
  skipNavigation,
  onCreated,
}) => {
  const store = useStore();
  const { drive: driveSubject } = useSettings();
  const formId = useId();
  const [useExistingClass, setUseExistingClass] =
    useState(!!initialExistingClass);
  const [existingClass, setExistingClass] = useState<string | undefined>(
    initialExistingClass,
  );
  const initialTemplate =
    TABLE_TEMPLATES.find(t => t.id === initialTemplateId) ?? TABLE_TEMPLATES[0];
  const [name, setName] = useState(() => defaultNameFor(initialTemplate));
  const [templateId, setTemplateId] = useState(initialTemplate.id);
  const [showTemplatePicker, setShowTemplatePicker] =
    useState(!initialTemplateId);
  // What a single row is called ("Issue", "Employee") — names the row class.
  // Follows the table name (singularized) until the user edits it themselves.
  const [rowName, setRowName] = useState(initialTemplate.rowName);
  const [rowNameEdited, setRowNameEdited] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string>();
  const draft = useRef<BlankTableDraft>({ registered: false });
  const submitting = useRef(false);
  const nameInputRef = useRef<HTMLInputElement>(null);

  const hasName = name.trim() !== '';
  const hasRowName = rowName.trim() !== '';
  const saveDisabled =
    templateId === 'blank' && useExistingClass
      ? !hasName || !existingClass
      : !hasName || !hasRowName;

  const addToOntology = useAddToOntology();
  const saveAndNavigate = useSaveAndNavigate();
  const navigate = useNavigateWithTransition();

  const onCancel = useCallback(() => {
    onClose();
  }, [onClose]);

  const create = useCallback(async () => {
    // A template produces a fully-configured table (class + columns + views) in
    // one shot via the shared spec builder, then we open it.
    const template = TABLE_TEMPLATES.find(t => t.id === templateId);

    if (template?.spec) {
      const { tableSubject } = await instantiateTableTemplate(
        store,
        template.id,
        name,
        rowName,
        { parent, driveSubject, addToOntology },
      );

      if (!skipNavigation) {
        navigate(constructOpenURL(tableSubject));
      }

      return;
    }

    let classSubject: string;

    if (!useExistingClass) {
      if (!draft.current.rowClass) {
        const parentSubject = await resolveOntologyParent(store, driveSubject);
        draft.current.rowClass = await createRowClass(store, {
          parent: parentSubject,
          tableName: name,
          rowName,
        });
      } else {
        await updateDraft(
          draft.current.rowClass,
          rowClassNaming(name, rowName),
        );
      }

      const rowClass = draft.current.rowClass;

      if (!draft.current.registered) {
        await addToOntology(rowClass);
        draft.current.registered = true;
      } else if (rowClass.hasUnsavedChanges()) {
        await rowClass.save();
      }

      classSubject = rowClass.subject;
    } else {
      if (existingClass === undefined) {
        throw new Error('Existing class is undefined');
      }

      classSubject = existingClass;
    }

    const fields = {
      [core.properties.name]: name,
      [core.properties.classtype]: classSubject,
    };

    if (!draft.current.table) {
      draft.current.table = await store.newResource({
        parent,
        isA: dataBrowser.classes.table,
        propVals: fields,
      });
    } else {
      await updateDraft(draft.current.table, fields);
    }

    await saveAndNavigate(draft.current.table, {
      skipNavigation,
      onCreated,
      throwOnSaveError: true,
    });
  }, [
    name,
    rowName,
    templateId,
    parent,
    useExistingClass,
    existingClass,
    addToOntology,
    saveAndNavigate,
    navigate,
    skipNavigation,
    onCreated,
    store,
    driveSubject,
  ]);

  const [dialogProps, show, hide, isOpen] = useDialog({
    onCancel,
    onSuccess: onClose,
  });

  /**
   * Builds the table with the dialog still up. A template is a few dozen
   * commits, so closing first would leave the user on the previous page with
   * nothing to look at; the Create button carries the wait instead, and the
   * dialog only closes once there is a table to navigate to.
   */
  const onSubmit = useCallback(
    async (e: FormEvent) => {
      e.preventDefault();

      if (saveDisabled || submitting.current) return;

      submitting.current = true;

      setCreating(true);
      setError(undefined);

      try {
        await create();
        hide(true);
      } catch (err) {
        submitting.current = false;
        setCreating(false);
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [create, hide, saveDisabled],
  );

  useEffect(() => {
    show();
  }, []);

  useEffect(() => {
    if (isOpen) {
      nameInputRef.current?.focus();
      nameInputRef.current?.select();
    }
  }, [isOpen]);

  return (
    <Dialog {...dialogProps} disableLightDismiss={creating}>
      {isOpen && (
        <>
          <RelativeDialogTitle key='title'>
            <h1 key='heading'>New Table</h1>
            <BetaBadge key='badge' />
          </RelativeDialogTitle>
          <WiderDialogContent key='content'>
            <form id={formId} onSubmit={onSubmit}>
              <Field key='template' label='Start from'>
                {!showTemplatePicker && (
                  <Row>
                    <strong>
                      {TABLE_TEMPLATES.find(t => t.id === templateId)?.title}
                    </strong>
                    <Button
                      subtle
                      disabled={creating}
                      onClick={() => setShowTemplatePicker(true)}
                    >
                      Change template
                    </Button>
                  </Row>
                )}
                {showTemplatePicker && (
                  <TemplateGrid>
                    {TABLE_TEMPLATES.map(template => (
                      <TemplateCard
                        key={template.id}
                        type='button'
                        disabled={creating}
                        $selected={template.id === templateId}
                        onClick={() => {
                          setTemplateId(template.id);

                          // Follow the template's default name, but never
                          // overwrite a name the user typed themselves.
                          const isDefaultName = TABLE_TEMPLATES.some(
                            t => name === defaultNameFor(t),
                          );
                          const nextName = isDefaultName
                            ? defaultNameFor(template)
                            : name;
                          setName(nextName);

                          if (!rowNameEdited) {
                            setRowName(suggestRowName(nextName, template));
                          }
                        }}
                        title={template.description}
                      >
                        <TemplateHeading key='title'>
                          <template.icon key='icon' aria-hidden />
                          <strong key='name'>{template.title}</strong>
                        </TemplateHeading>
                        <TemplateDescription key='description'>
                          {template.description}
                        </TemplateDescription>
                      </TemplateCard>
                    ))}
                  </TemplateGrid>
                )}
              </Field>
              <Field key='name' required label='Name'>
                <InputWrapper>
                  <InputStyled
                    ref={nameInputRef}
                    disabled={creating}
                    placeholder='New Table'
                    value={name}
                    onChange={e => {
                      setName(e.target.value);

                      if (!rowNameEdited) {
                        const template = TABLE_TEMPLATES.find(
                          t => t.id === templateId,
                        );

                        if (template) {
                          setRowName(suggestRowName(e.target.value, template));
                        }
                      }
                    }}
                  />
                </InputWrapper>
              </Field>
              {!(templateId === 'blank' && useExistingClass) && (
                <Field
                  key='row-name'
                  required
                  label='Each row is a'
                  helper='Names the class of the rows — e.g. every row of an Employees table is an Employee.'
                >
                  <InputWrapper>
                    <InputStyled
                      disabled={creating}
                      placeholder='Row'
                      value={rowName}
                      onChange={e => {
                        setRowName(e.target.value);
                        setRowNameEdited(true);
                      }}
                    />
                  </InputWrapper>
                </Field>
              )}
              {templateId === 'blank' && (
                <React.Fragment key='existing-class'>
                  <CheckboxLabel key='checkbox'>
                    <Checkbox
                      key='input'
                      disabled={creating}
                      checked={useExistingClass}
                      onChange={setUseExistingClass}
                    />
                    Use existing class
                  </CheckboxLabel>
                  <Field key='selector'>
                    {useExistingClass && (
                      <ResourceSelector
                        hideCreateOption
                        disabled={creating}
                        isA={core.classes.class}
                        setSubject={setExistingClass}
                        value={existingClass}
                      />
                    )}
                  </Field>
                </React.Fragment>
              )}
              {error && (
                <InlineErrMessage ref={revealSaveError} role='alert'>
                  {error}
                </InlineErrMessage>
              )}
            </form>
          </WiderDialogContent>
          <DialogActions key='actions'>
            <Button
              key='cancel'
              onClick={() => hide(false)}
              subtle
              disabled={creating}
            >
              Cancel
            </Button>
            <Button
              key='create'
              type='submit'
              form={formId}
              disabled={saveDisabled || creating}
              loading={creating ? 'Creating table…' : undefined}
            >
              Create
            </Button>
          </DialogActions>
        </>
      )}
    </Dialog>
  );
};

const WiderDialogContent = styled(DialogContent)`
  /* width: min(80vw, 20rem); */
`;

const TemplateGrid = styled.div`
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(9rem, 1fr));
  gap: 0.5rem;
  /* The catalogue keeps growing; scroll it instead of pushing the name field
     and the Create button off the dialog. */
  max-height: min(40vh, 18rem);
  overflow-y: auto;
  padding-right: 0.25rem;
  /* Rows line up, so the scroll edge cuts between cards rather than through
     the middle of one. */
  grid-auto-rows: 1fr;
`;

const TemplateHeading = styled.span`
  display: flex;
  align-items: center;
  gap: 0.5ch;

  svg {
    color: ${p => p.theme.colors.textLight};
    flex-shrink: 0;
  }
`;

const TemplateCard = styled.button<{ $selected: boolean }>`
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  text-align: left;
  padding: 0.6rem 0.75rem;
  border-radius: ${p => p.theme.radius};
  border: 1px solid
    ${p => (p.$selected ? p.theme.colors.main : p.theme.colors.bg2)};
  background-color: ${p =>
    p.$selected ? p.theme.colors.mainSelectedBg : p.theme.colors.bg};
  color: ${p => p.theme.colors.text};
  cursor: pointer;

  &:hover {
    border-color: ${p => p.theme.colors.main};
  }
`;

const TemplateDescription = styled.span`
  font-size: 0.8em;
  color: ${p => p.theme.colors.textLight};
  /* Two lines, so every card is the same height. The card's title attribute
     carries the whole description. */
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
`;

const RelativeDialogTitle = styled(DialogTitle)`
  display: flex;
  align-items: flex-start;
  gap: 1ch;
`;
