import { collections, core } from '@tomic/react';
import { useState } from 'react';
import Field from '../../../Field';
import {
  InputWrapper,
  InputStyled,
} from '@tomic/ui/components/forms/InputStyles';
import type { CustomResourceDialogProps } from '../../useNewResourceUI';
import { useCreateAndNavigate } from '../../../../../hooks/useCreateAndNavigate';
import { ResourceSelector } from '../../../ResourceSelector';
import { CreateResourceDialog, NameField } from './CreateResourceDialog';

export function NewCollectionDialog({
  parent,
  onClose,
  skipNavigation,
  onCreated,
}: CustomResourceDialogProps) {
  const [name, setName] = useState('New Collection');
  const [valueFilter, setValue] = useState<string | undefined>();
  const [propertyFilter, setProperty] = useState<string | undefined>();
  const create = useCreateAndNavigate();

  return (
    <CreateResourceDialog
      title='New Collection'
      onClose={onClose}
      submitLabel='Ok'
      disabled={!name.trim() || (!propertyFilter && !valueFilter)}
      onCreate={() =>
        create(
          collections.classes.collection,
          {
            [core.properties.name]: name,
            [collections.properties.value]: valueFilter,
            [collections.properties.property]: propertyFilter,
            [collections.properties.pageSize]: 30,
            [collections.properties.currentPage]: 0,
          },
          { parent, onCreated, skipNavigation },
        )
      }
    >
      <NameField
        label='name'
        placeholder='Name your Collection'
        value={name}
        onChange={setName}
      />
      <Field label='property'>
        <div>
          <ResourceSelector
            isA={core.classes.property}
            setSubject={setProperty}
            value={propertyFilter}
          />
        </div>
      </Field>
      <Field label='value'>
        <InputWrapper>
          <InputStyled
            placeholder='Set a value filter (optional)'
            value={valueFilter ?? ''}
            onChange={e => setValue(e.target.value)}
          />
        </InputWrapper>
      </Field>
    </CreateResourceDialog>
  );
}
