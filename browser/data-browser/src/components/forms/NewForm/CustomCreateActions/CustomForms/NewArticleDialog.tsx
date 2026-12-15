import { core, dataBrowser, isAtomicIdentifier } from '@tomic/react';
import { useState } from 'react';
import { stringToSlug } from '@tomic/resource-ui/helpers/stringToSlug';
import type { CustomResourceDialogProps } from '../../useNewResourceUI';
import { useCreateAndNavigate } from '../../../../../hooks/useCreateAndNavigate';
import {
  CreateResourceDialog,
  Explanation,
  NameField,
} from './CreateResourceDialog';

export function NewArticleDialog({
  parent,
  onClose,
  skipNavigation,
  onCreated,
}: CustomResourceDialogProps) {
  const [name, setName] = useState('');
  // Atomic identifiers are generated on save and cannot include a URL path.
  const useTitleInUrl = !isAtomicIdentifier(parent);
  const slug = stringToSlug(name);
  const create = useCreateAndNavigate();

  return (
    <CreateResourceDialog
      title='New Article'
      onClose={onClose}
      disabled={useTitleInUrl ? !slug : !name.trim()}
      onCreate={() =>
        create(
          dataBrowser.classes.article,
          { [core.properties.name]: name, [core.properties.description]: '' },
          {
            parent,
            subject: useTitleInUrl ? `${parent}/${slug}` : undefined,
            onCreated,
            skipNavigation,
          },
        )
      }
    >
      <NameField
        label='Title'
        placeholder='New Article'
        value={name}
        onChange={setName}
      />
      {useTitleInUrl && (
        <Explanation>
          Title is used to construct the subject, keep in mind that the subject
          cannot be changed later.
        </Explanation>
      )}
    </CreateResourceDialog>
  );
}
