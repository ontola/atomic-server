import {
  isReadOnlyRefusal,
  JSONValue,
  Resource,
  SaveQueuedError,
  useStore,
} from '@tomic/react';
import { useCallback } from 'react';
import toast from 'react-hot-toast';
import { constructOpenURL } from '../helpers/navigation';
import { useNavigate } from '@tanstack/react-router';

interface SaveAndNavigateOptions {
  /** Query parameters for the resource / endpoint. */
  extraParams?: Record<string, string>;
  onCreated?: (resource: Resource) => Promise<void> | void;
  skipNavigation?: boolean;
  /** Let a form retain its draft and display a failed save inline. */
  throwOnSaveError?: boolean;
}

export type CreateAndNavigate = (
  isA: string,
  propVals: Record<string, JSONValue>,
  options: SaveAndNavigateOptions & {
    parent?: string;
    noParent?: boolean;
    subject?: string;
    skipNotify?: boolean;
  },
) => Promise<Resource>;

/**
 * Rethrows anything but a {@link SaveQueuedError}. A queued save already has
 * its resource on this device and the outbox sends it, so a flow that builds
 * several resources (a form, its table and its first page) carries on. For
 * `.catch(keepQueued)` after a save or a helper that saves.
 */
export function keepQueued(error: unknown): void {
  if (!(error instanceof SaveQueuedError)) throw error;
}

/** Create a resource, save it and open it. */
export function useCreateAndNavigate(): CreateAndNavigate {
  const store = useStore();
  const saveAndNavigate = useSaveAndNavigate();

  return useCallback<CreateAndNavigate>(
    async (isA, propVals, { parent, noParent, subject, ...options }) => {
      const resource = await store.newResource({
        subject,
        isA,
        parent,
        propVals,
        noParent,
      });

      return saveAndNavigate(resource, options);
    },
    [store, saveAndNavigate],
  );
}

/** Save a prepared resource, so a form can retry the same draft. */
export function useSaveAndNavigate() {
  const store = useStore();
  const navigate = useNavigate();

  return useCallback(
    async (
      resource: Resource,
      {
        extraParams,
        onCreated,
        skipNavigation,
        throwOnSaveError,
      }: SaveAndNavigateOptions,
    ): Promise<Resource> => {
      try {
        await resource.save();
      } catch (e) {
        // A queued resource already exists on this device. Continue opening it.
        if (!(e instanceof SaveQueuedError)) {
          store.notifyError(e);
          if (throwOnSaveError) throw e;

          // `notifyError` said that the person can only read this.
          if (!isReadOnlyRefusal(e)) toast.error('Failed to save new resource');

          return resource;
        }
      }

      try {
        if (onCreated) {
          await onCreated(resource);
        }

        // Notify subscribers (collections, sidebars, message lists) BEFORE
        // navigation so the optimistic-add path runs synchronously
        // against the still-active DOM. If we navigate first, the route
        // change can suspend or re-render before
        // `applyResourceChange` has a chance to settle into the
        // collection, and downstream `expect(...).toBeVisible()` checks
        // poll the new page mid-mount instead of seeing the new
        // resource immediately.
        store.notifyResourceManuallyCreated(resource);

        if (!skipNavigation) {
          await navigate({
            to: constructOpenURL(resource.subject, extraParams),
          });
        }
      } catch (e) {
        store.notifyError(e);
        // The resource already exists, so the create form must not offer to save again.
        toast.error('Failed to save new resource');
      }

      return resource;
    },
    [store, navigate],
  );
}
