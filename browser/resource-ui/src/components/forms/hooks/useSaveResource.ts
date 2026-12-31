import { isReadOnlyRefusal, Resource, useStore } from '@tomic/react';
import { useCallback, useState } from 'react';
import toast from 'react-hot-toast';

export type UseSaveResourceResult = [
  save: (e: React.SyntheticEvent) => void,
  saving: boolean,
  error: Error | undefined,
];

/**
 * Hook that handles saving a resource that is being edited by a form.
 *
 * @param resource The resource to save.
 * @param onSaveSucces Callback that is called when the resource is saved successfully.
 * @param saveWith Saves instead of `resource.save()`.
 */
export const useSaveResource = (
  resource: Resource,
  onSaveSucces?: () => void,
  saveWith?: () => Promise<unknown>,
): UseSaveResourceResult => {
  const store = useStore();
  const [saving, setSaving] = useState(false);
  const [error, setErr] = useState<Error | undefined>(undefined);

  const save = useCallback(
    async (e: React.SyntheticEvent) => {
      e.preventDefault();
      setSaving(true);
      setErr(undefined);

      try {
        await (saveWith ? saveWith() : resource.save());
        setSaving(false);
        onSaveSucces?.();

        if (resource.new) {
          store.notifyResourceManuallyCreated(resource);
        }
      } catch (err) {
        setErr(err);
        setSaving(false);
        // The store said that the person can only read this.
        if (!isReadOnlyRefusal(err)) toast.error('Could not save resource');
      }
    },
    [resource, store, onSaveSucces, saveWith],
  );

  return [save, saving, error];
};
