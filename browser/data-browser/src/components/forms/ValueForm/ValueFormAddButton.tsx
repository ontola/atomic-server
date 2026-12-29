import {
  useCanWrite,
  useValue,
  type Datatype,
  type Resource,
} from '@tomic/react';
import { ValueForm } from '@tomic/resource-ui/components/forms/ValueForm/ValueForm';
import { useState } from 'react';
import { SkeletonButton } from '@tomic/ui/components/SkeletonButton';
import { FaPlus } from 'react-icons/fa6';
import { styled } from 'styled-components';

interface ValueFormAddButtonProps {
  resource: Resource;
  propertyURL: string;
  datatype: Datatype;
  buttonLabel: string;
}

export const ValueFormAddButton: React.FC<
  React.PropsWithChildren<ValueFormAddButtonProps>
> = ({ resource, propertyURL, datatype, buttonLabel, children }) => {
  const [value] = useValue(resource, propertyURL);
  const [showForm, setShowForm] = useState(false);
  const hasValue = value !== undefined && value !== '';
  const canWrite = useCanWrite(resource);

  if (showForm || hasValue) {
    return (
      <>
        {children}
        <ValueForm
          resource={resource}
          propertyURL={propertyURL}
          datatype={datatype}
          defaultEditState={showForm}
          onStateChange={setShowForm}
        />
      </>
    );
  }

  // Someone who may only read it has nothing to add (#3371).
  if (!canWrite) return null;

  return (
    <StyledSkeletonButton onClick={() => setShowForm(true)}>
      <FaPlus />
      {buttonLabel}
    </StyledSkeletonButton>
  );
};

const StyledSkeletonButton = styled(SkeletonButton)`
  height: 5rem;
  width: 100%;
`;
