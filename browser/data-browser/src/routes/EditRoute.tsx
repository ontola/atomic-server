import { useEffect } from 'react';
import { ResourceForm } from '@tomic/resource-ui/components/forms/ResourceForm';
import { ClassDetail } from '../components/ClassDetail';
import { createRoute } from '@tanstack/react-router';
import { pathNames } from './paths';
import { appRoute } from './RootRoutes';
import {
  ResourceActionPage,
  type ResourceActionProps,
} from './ResourceActionPage';

export const EditRoute = createRoute({
  path: pathNames.edit,
  component: () => <ResourceActionPage action='edit' Content={Edit} />,
  getParentRoute: () => appRoute,
});

function Edit({ resource, goBack }: ResourceActionProps) {
  useEffect(
    () => () => {
      if (resource.hasUnsavedChanges()) void resource.refresh();
    },
    [resource],
  );

  return (
    <>
      <ClassDetail resource={resource} />
      <ResourceForm resource={resource} onCancel={goBack} />
    </>
  );
}
