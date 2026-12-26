import { useStore } from '@tomic/react';
import { useEffect, useId, useState } from 'react';
import { styled } from 'styled-components';
import { useVaultBackedUp } from '../helpers/managed/useVaultBackedUp';
import {
  getNewDrivePlaces,
  type NewDrivePlace,
  type NewDrivePlaces,
} from '../helpers/newDrivePlaces';
import { Price } from '../helpers/cloudServerPrice';
import { sameOrigin, serverLabel } from '../helpers/serverUrl';
import { isRunningInTauri } from '../helpers/tauri';
import { useAccountState } from '../hooks/useAccountState';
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

function placeLabel(place: NewDrivePlace): string {
  if (place === 'device') return 'This device';
  if (place === 'cloud') return 'Cloud Server';

  return serverLabel(place);
}

interface NewDrivePlaceFieldProps {
  /** Undefined while the servers are still being asked. */
  options: NewDrivePlaces | undefined;
  value: NewDrivePlace | undefined;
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

  if (!options || !value)
    return (
      <Field label='Keep this drive on' fieldId={id}>
        <BasicSelect id={id} disabled aria-busy>
          <option>Looking for your servers…</option>
        </BasicSelect>
      </Field>
    );

  const missing = options.unanswered && serverLabel(options.unanswered);
  const price = options.cloudPrice && <Price value={options.cloudPrice} />;
  const chosen = serverLabel(value);
  // The Flutter app exchanges changes with one server at a time.
  const inUse =
    options.inUse &&
    value !== 'device' &&
    !sameOrigin(value, options.inUse) &&
    serverLabel(options.inUse);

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
              {placeLabel(place)}
            </option>
          ))}
        </BasicSelect>
      </Field>
      {value === 'device' && <DeviceNote />}
      {value === 'cloud' && (
        <Note>
          The drive stays on this device until you turn on Cloud Server,
          available from {price}. You do that on the next page, and pay nothing
          before you confirm.
        </Note>
      )}
      {inUse && (
        <Note>
          The app is connected to {inUse}. Later changes to this drive wait on
          this device until you switch to {chosen}.
        </Note>
      )}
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
  const hasAccount = useAccountState().status === 'signed-in';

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
