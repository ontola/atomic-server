import { useStore } from '@tomic/react';
import { useEffect, useId, useState } from 'react';
import { styled } from 'styled-components';
import { useVaultBackedUp } from '../helpers/managed/useVaultBackedUp';
import {
  getNewDrivePlaces,
  type NewDrivePlace,
  type NewDrivePlaces,
} from '../helpers/newDrivePlaces';
import { serverLabel } from '../helpers/serverUrl';
import { isRunningInTauri } from '../helpers/tauri';
import { useHasManagedAccount } from '../hooks/useHasManagedAccount';
import { BasicSelect } from './forms/BasicSelect';
import Field from './forms/Field';

/** The places a new drive can live, or undefined while asking the servers. */
export function useNewDrivePlaces(): NewDrivePlaces | undefined {
  const store = useStore();
  const [places, setPlaces] = useState<NewDrivePlaces>();

  useEffect(() => {
    let active = true;
    void getNewDrivePlaces(store).then(found => {
      if (active) setPlaces(found);
    });

    return () => {
      active = false;
    };
  }, [store]);

  return places;
}

interface NewDrivePlaceFieldProps {
  options: NewDrivePlaces;
  value: NewDrivePlace;
  onChange: (place: NewDrivePlace) => void;
  disabled?: boolean;
}

/** The choice of where a new drive lives, for the dialog and the page. */
export function NewDrivePlaceField({
  options,
  value,
  onChange,
  disabled,
}: NewDrivePlaceFieldProps) {
  const id = useId();
  const missing = options.unanswered && serverLabel(options.unanswered);

  return (
    <div>
      <Field label='Keep this drive on' fieldId={id}>
        <BasicSelect
          id={id}
          value={value}
          disabled={disabled}
          onChange={e => onChange(e.target.value)}
        >
          {options.places.map(place => (
            <option key={place} value={place}>
              {place === 'device' ? 'This device' : serverLabel(place)}
            </option>
          ))}
        </BasicSelect>
      </Field>
      {value === 'device' && <DeviceNote />}
      {missing && <Note>{missing} does not answer right now.</Note>}
    </div>
  );
}

/** Says what else keeps the drive. A new drive is backed up like the personal
 * drive is; "only" is said when there is no account to back it up. */
function DeviceNote() {
  const store = useStore();
  const [home, setHome] = useState<string>();
  const backedUp = useVaultBackedUp(home, !!home);
  const hasAccount = useHasManagedAccount();

  useEffect(() => {
    store
      .getAgent()
      ?.privateDriveSubject()
      .then(setHome, () => undefined);
  }, [store]);

  // On desktop a new drive is not backed up by itself, and the app's node can
  // sync it with paired devices, so neither text is certain there.
  if (isRunningInTauri()) return null;

  if (backedUp)
    return <Note>Cloud Vault keeps an encrypted backup of it.</Note>;

  if (backedUp === false && !hasAccount)
    return <Note>Only on this device, without a backup.</Note>;

  return null;
}

const Note = styled.p`
  margin: 0;
  font-size: 0.9rem;
  color: ${p => p.theme.colors.textLight};
`;
