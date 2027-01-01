import {
  type AtomicValue,
  Core,
  JSONValue,
  useResource,
  useStore,
} from '@tomic/react';
import { useState, useCallback, type JSX } from 'react';
import { Button } from '@tomic/ui/components/Button';
import {
  DialogTitle,
  DialogContent,
  DialogActions,
} from '../../Dialog/index.js';
import { ErrorBlock, ErrorLook } from '../../ErrorLook.js';
import { useNameInForm } from '../hooks/useNameInForm.js';
import { useSaveResource } from '../hooks/useSaveResource.js';
import { InlineErrMessage } from '@tomic/ui/components/forms/InputStyles';
import { ResourceForm, ResourceFormVariant } from '../ResourceForm.js';

export interface NewFormProps {
  classSubject: string;
}
import { NewFormTitle, NewFormTitleVariant } from './NewFormTitle.js';
import { saveValues } from '../../../helpers/saveValues.js';
import { SubjectField } from './SubjectField.js';
import { useNewForm } from './useNewForm.js';

export interface NewFormDialogProps extends NewFormProps {
  initialProps?: Record<string, JSONValue>;
  parent: string;
  onSaveClick: (subject: string) => void;
  onCancel: () => void;
  /** Only the columns of the class, by the names a table shows, for somebody
   *  who does not know Atomic Data. */
  simple?: boolean;
  /** Changes this resource instead of making one: `initialProps` are the
   *  values it had. Until Save, and after Cancel, it is as it was. */
  edits?: string;
}

/** Form for instantiating a new Resource from some Class in a Modal / Dialog view */
export const NewFormDialog = ({
  classSubject,
  onCancel,
  initialProps,
  onSaveClick,
  parent,
  simple,
  edits,
}: NewFormDialogProps): JSX.Element => {
  const store = useStore();
  const klass = useResource<Core.Class>(classSubject);
  const editedName = useNameInForm(edits, classSubject);
  const [subject, setSubject] = useState<string>();
  const [isFormValid, setIsFormValid] = useState(false);
  const { subjectErr, subjectValue, setSubjectValue, resource, initialized } =
    useNewForm({
      klass,
      setSubject,
      initialSubject: subject,
      parent,
      initialProps,
    });

  const handleValidationChange = useCallback((valid: boolean) => {
    setIsFormValid(valid);
  }, []);

  const onResourceSave = useCallback(() => {
    onSaveClick(edits ?? resource.subject);
  }, [onSaveClick, resource, edits]);

  /** What was changed in the draft goes to the resource itself. */
  const saveEdits = useCallback(async () => {
    const target = await store.getResource(edits!);
    const before = initialProps ?? {};
    const changed: Record<string, AtomicValue | undefined> = {};

    for (const property of new Set([
      ...Object.keys(before),
      ...(klass.props.requires ?? []),
      ...(klass.props.recommends ?? []),
    ])) {
      const value = resource.get(property);
      if (JSON.stringify(value) === JSON.stringify(before[property])) continue;
      changed[property] = value;
    }

    await saveValues(store, target, changed);
  }, [store, edits, initialProps, klass, resource]);

  const [save, saving, error] = useSaveResource(
    resource,
    onResourceSave,
    edits ? saveEdits : undefined,
  );

  const saveIfValid = (e: React.SyntheticEvent) => {
    e.preventDefault();
    if (isFormValid && !saving) save(e);
  };

  if (!parent) {
    return <ErrorLook>No parent set</ErrorLook>;
  }

  if (resource.error) {
    return <ErrorBlock error={resource.error}></ErrorBlock>;
  }

  if (subjectErr && !initialized) {
    return <ErrorBlock error={subjectErr}></ErrorBlock>;
  }

  if (!initialized) {
    return <>loading</>;
  }

  return (
    <>
      <DialogTitle>
        {simple ? (
          <h1>{edits ? <>Edit {editedName}</> : <>New {klass.title}</>}</h1>
        ) : (
          <NewFormTitle
            classSubject={classSubject}
            variant={NewFormTitleVariant.Dialog}
          />
        )}
      </DialogTitle>
      <DialogContent>
        {!simple && (
          <SubjectField
            error={subjectErr}
            value={subjectValue}
            onChange={setSubjectValue}
          />
        )}
        {/* Key is required for re-rendering when subject changes */}
        <ResourceForm
          resource={resource}
          classSubject={classSubject}
          key={`${classSubject}+${subjectValue}`}
          variant={ResourceFormVariant.Dialog}
          onSave={onResourceSave}
          onValidationChange={handleValidationChange}
          simple={simple}
          edits={edits}
          onSubmit={simple ? saveIfValid : undefined}
        />
      </DialogContent>
      <DialogActions>
        {error && <InlineErrMessage>{error.message}</InlineErrMessage>}
        <Button subtle onClick={onCancel}>
          Cancel
        </Button>
        <Button onClick={save} disabled={saving || !isFormValid}>
          Save
        </Button>
      </DialogActions>
    </>
  );
};
