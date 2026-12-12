import { useState, type JSX } from 'react';
import { useCanWrite, useSaveState } from '@tomic/react';
import {
  ResourceActionPage,
  type ResourceActionProps,
} from '../ResourceActionPage';
import { Button } from '@tomic/ui/components/Button';
import toast from 'react-hot-toast';
import { ErrorLook } from '../../components/ErrorLook';
import { useRights } from './useRights';
import { PermissionsTable } from './PermissionsTable';
import { useInheritedRights } from './useInheritedRights';
import { appRoute } from '../RootRoutes';
import { pathNames } from '../paths';
import { createRoute } from '@tanstack/react-router';

export const ShareRoute = createRoute({
  path: pathNames.share,
  component: () => <ResourceActionPage action='share' Content={SharePage} />,
  getParentRoute: () => appRoute,
  validateSearch: search => ({
    subject: search.subject as string,
  }),
});

/** Form for managing and viewing rights for this resource */
function SharePage({ resource, goBack }: ResourceActionProps): JSX.Element {
  const saveState = useSaveState(resource);
  const canWrite = useCanWrite(resource);
  const [err, setErr] = useState<Error | undefined>(undefined);
  const inheritedRights = useInheritedRights(resource);

  const [resourceRights, updateResourceRights] = useRights(resource, setErr);

  async function handleSave() {
    try {
      await resource.save();
      goBack();
    } catch (e) {
      toast.error(e.message);
    }
  }

  return (
    <>
      <PermissionsTable
        title='Permissions set here:'
        rights={resourceRights}
        onChange={canWrite ? updateResourceRights : undefined}
      />
      {canWrite && (
        <span>
          <Button
            disabled={
              saveState.kind === 'saving' || !resource.hasUnsavedChanges()
            }
            onClick={handleSave}
          >
            Save
          </Button>
        </span>
      )}
      {err && <ErrorLook>{err.message}</ErrorLook>}
      {inheritedRights.length > 0 && (
        <PermissionsTable
          title='Inherited permissions:'
          rights={inheritedRights}
          inherited
        />
      )}
      <p>
        <span>Read more about permissions in the</span>{' '}
        <a
          target='_blank'
          href='https://docs.atomicdata.dev/hierarchy'
          rel='noreferrer'
        >
          Atomic Data Docs
        </a>
      </p>
    </>
  );
}
