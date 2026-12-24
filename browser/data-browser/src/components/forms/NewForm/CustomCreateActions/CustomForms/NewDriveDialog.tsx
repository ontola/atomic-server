import { useEffect, useRef, useState, type FC } from 'react';
import { useStore } from '@tomic/react';
import {
  hasPlaceChoice,
  rememberNewDrivePlace,
  type NewDrivePlace,
} from '../../../../../helpers/newDrivePlaces';
import { useCreateDrive } from '../../../../../hooks/useCreateDrive';
import {
  NewDrivePlaceField,
  useNewDrivePlaces,
} from '../../../../NewDrivePlaceField';
import type { CustomResourceDialogProps } from '../../useNewResourceUI';
import { CreateResourceDialog } from './CreateResourceDialog';

/**
 * Asks where the new drive should live. With one possible place there is
 * nothing to ask: it makes the drive and closes.
 */
export const NewDriveDialog: FC<CustomResourceDialogProps> = ({
  onClose,
  onCreated,
  skipNavigation,
}) => {
  const store = useStore();
  const createDrive = useCreateDrive();
  const options = useNewDrivePlaces();
  const [picked, setPicked] = useState<NewDrivePlace>();
  const started = useRef(false);
  const ask = options && hasPlaceChoice(options);
  const place = picked ?? options?.initial;

  const create = async (where: NewDrivePlace) => {
    const resource = await createDrive(where, { skipNavigation });
    onCreated?.(resource);
  };

  useEffect(() => {
    if (!options || ask || started.current) return;
    started.current = true;

    create(options.initial)
      .catch(e => store.notifyError(e))
      .then(onClose);
  });

  if (!ask || !place) return null;

  return (
    <CreateResourceDialog
      title='New drive'
      onClose={onClose}
      disabled={false}
      onCreate={async () => {
        await create(place);
        rememberNewDrivePlace(place);
      }}
    >
      <NewDrivePlaceField
        options={options}
        value={place}
        onChange={setPicked}
      />
    </CreateResourceDialog>
  );
};
