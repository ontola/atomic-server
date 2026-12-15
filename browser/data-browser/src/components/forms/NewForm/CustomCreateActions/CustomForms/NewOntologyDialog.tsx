import { core } from '@tomic/react';
import { useState } from 'react';
import {
  stringToSlug,
  slugWhileTyping,
} from '@tomic/resource-ui/helpers/stringToSlug';
import type { CustomResourceDialogProps } from '../../useNewResourceUI';
import { useCreateAndNavigate } from '../../../../../hooks/useCreateAndNavigate';
import {
  CreateResourceDialog,
  Explanation,
  NameField,
} from './CreateResourceDialog';

export function NewOntologyDialog({
  parent,
  onClose,
  skipNavigation,
  onCreated,
}: CustomResourceDialogProps) {
  const [name, setName] = useState('');
  const shortname = stringToSlug(name);
  const create = useCreateAndNavigate();

  return (
    <CreateResourceDialog
      title='New Ontology'
      onClose={onClose}
      disabled={!shortname}
      onCreate={() =>
        create(
          core.classes.ontology,
          {
            [core.properties.shortname]: shortname,
            [core.properties.description]: 'description',
            [core.properties.classes]: [],
            [core.properties.properties]: [],
            [core.properties.instances]: [],
          },
          { parent, skipNavigation, onCreated },
        )
      }
    >
      <Explanation>
        An ontology is a collection of classes and properties that together
        describe a concept. Great for data models.
      </Explanation>
      <NameField
        label='Shortname'
        placeholder='my-ontology'
        value={name}
        onChange={value => setName(slugWhileTyping(value))}
      />
    </CreateResourceDialog>
  );
}
