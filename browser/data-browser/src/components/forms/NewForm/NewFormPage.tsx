import { useResource } from '@tomic/react';
import { ResourceForm } from '../ResourceForm';
import { NewFormTitle } from '@tomic/resource-ui/components/forms/NewForm/NewFormTitle';
import { SubjectField } from '@tomic/resource-ui/components/forms/NewForm/SubjectField';
import { useNewForm } from '@tomic/resource-ui/components/forms/NewForm/useNewForm';
import { Column } from '@tomic/ui/components/Row';

import type { JSX } from 'react';
import { useSearch } from '@tanstack/react-router';
import { paths } from '../../../routes/paths';
import { NewRoute } from '../../../routes/NewResource/NewRoute';

export type { NewFormProps } from '@tomic/resource-ui/components/forms/NewForm/NewFormDialog';
import type { NewFormProps } from '@tomic/resource-ui/components/forms/NewForm/NewFormDialog';

/** Fullpage Form for instantiating a new Resource from some Class */
export const NewFormFullPage = ({
  classSubject,
}: NewFormProps): JSX.Element => {
  const klass = useResource(classSubject);
  const {
    parent,
    parentSubject,
    newSubject: subject,
  } = useSearch({ strict: false });

  const navigate = NewRoute.useNavigate();

  const setSubject = (x: string) => {
    navigate({
      to: paths.new,
      search: prev => ({ ...prev, newSubject: x }),
      replace: true,
    });
  };

  const { initialized, subjectErr, subjectValue, setSubjectValue, resource } =
    useNewForm({
      klass,
      setSubject,
      initialSubject: subject,
      parent: parent ?? parentSubject,
    });

  if (!initialized) return <>Initializing Resource</>;

  return (
    <Column>
      <NewFormTitle classSubject={classSubject} />
      <SubjectField
        error={subjectErr}
        value={subjectValue}
        onChange={setSubjectValue}
      />
      {/* Key is required for re-rendering when subject changes */}
      <ResourceForm
        resource={resource}
        classSubject={classSubject}
        key={`${classSubject}+${subject}`}
      />
    </Column>
  );
};
