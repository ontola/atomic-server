import { useEffect, useRef, useState, type FC } from 'react';
import { useStore } from '@tomic/react';
import {
  hasPlaceChoice,
  rememberNewDrivePlace,
  type NewDrivePlace,
} from '../../../../../helpers/newDrivePlaces';
import {
  DriveStayedHereError,
  useCreateDrive,
} from '../../../../../hooks/useCreateDrive';
import { useNavigateWithTransition } from '../../../../../hooks/useNavigateWithTransition';
import { constructOpenURL } from '../../../../../helpers/navigation';
import {
  NewDrivePlaceField,
  useNewDrivePlaces,
} from '../../../../NewDrivePlaceField';
import type { CustomResourceDialogProps } from '../../useNewResourceUI';
import { CreateResourceDialog } from './CreateResourceDialog';

/**
 * Asks where the new drive should live. It opens at once, also while a server
 * is slow to answer. With one possible place there is nothing to ask: it makes
 * the drive and closes.
 */
export const NewDriveDialog: FC<CustomResourceDialogProps> = ({
  onClose,
  onCreated,
  skipNavigation,
}) => {
  const store = useStore();
  const createDrive = useCreateDrive();
  const navigate = useNavigateWithTransition();
  const options = useNewDrivePlaces();
  const [picked, setPicked] = useState<NewDrivePlace>();
  const started = useRef(false);
  const ask = options && hasPlaceChoice(options);
  const place = picked ?? options?.initial;

  const create = async (where: NewDrivePlace) => {
    try {
      const drive = await createDrive(where, { skipNavigation });
      onCreated?.(drive);
      if (ask) rememberNewDrivePlace(where);
    } catch (e) {
      if (!(e instanceof DriveStayedHereError)) throw e;
      // There is a drive: a second try from this dialog would make another.
      store.notifyError(e);
      onCreated?.(e.drive);
      if (!skipNavigation) navigate(constructOpenURL(e.drive.subject));
    }
  };

  useEffect(() => {
    if (!options || ask || started.current) return;
    started.current = true;

    create(options.initial)
      .catch(e => store.notifyError(e))
      .then(onClose);
  });

  if (options && !ask) return null;

  return (
    <CreateResourceDialog
      title='New drive'
      onClose={onClose}
      disabled={!place}
      onCreate={async () => place && create(place)}
    >
      <NewDrivePlaceField
        options={options}
        value={place}
        onChange={setPicked}
      />
    </CreateResourceDialog>
  );
};
