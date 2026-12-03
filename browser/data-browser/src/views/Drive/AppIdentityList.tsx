import type React from 'react';
import { useChildren } from '@tomic/react';
import ResourceRow from '../ResourceRow';
import { SettingsSection } from '@components/Settings';
import { Column } from '@tomic/ui/components/Row';
import { useAppIdentitiesFolder } from '@hooks/useAppIdentitiesFolder';

/**
 * The agents apps in this drive write as. Open one to see what it can write;
 * taking its DID off a resource's rights revokes that app. Hidden when there
 * are none.
 */
export const AppIdentityList: React.FC<{ drive: string }> = ({ drive }) => {
  const folder = useAppIdentitiesFolder(drive);

  if (!folder) return null;

  return <Identities folder={folder} />;
};

const Identities: React.FC<{ folder: string }> = ({ folder }) => {
  const { subjects } = useChildren(folder);

  if (subjects.length === 0) return null;

  return (
    <SettingsSection label='App identities' initialState>
      <Column gap='0.5rem'>
        {subjects.map(subject => (
          <ResourceRow key={subject} subject={subject} />
        ))}
      </Column>
    </SettingsSection>
  );
};
