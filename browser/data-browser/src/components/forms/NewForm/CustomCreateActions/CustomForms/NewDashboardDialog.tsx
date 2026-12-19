import { core, dataBrowser } from '@tomic/react';
import { useState } from 'react';
import { useCreateAndNavigate } from '../../../../../hooks/useCreateAndNavigate';
import type { CustomResourceDialogProps } from '../../useNewResourceUI';
import {
  CreateResourceDialog,
  Explanation,
  NameField,
} from './CreateResourceDialog';

// The dashboard editor adds blocks and layout after creation.
export function NewDashboardDialog({
  parent,
  onClose,
  skipNavigation,
  onCreated,
}: CustomResourceDialogProps) {
  const [name, setName] = useState('');
  const create = useCreateAndNavigate();

  return (
    <CreateResourceDialog
      title='New Dashboard'
      onClose={onClose}
      disabled={!name.trim()}
      submitTestId='new-dashboard-create'
      onCreate={() =>
        create(
          dataBrowser.classes.dashboard,
          { [core.properties.name]: name.trim() },
          { parent, skipNavigation, onCreated },
        )
      }
    >
      <NameField
        label='Name'
        placeholder='Overview'
        value={name}
        onChange={setName}
        testId='new-dashboard-name'
      />
      <Explanation>
        You add its blocks — numbers, charts, buttons, tables — on the dashboard
        itself.
      </Explanation>
    </CreateResourceDialog>
  );
}
