import { createContext, useContext } from 'react';

interface ResourceFormContext {
  inResourceForm: boolean;
  /** The form of a row, for somebody who knows the table and not Atomic Data:
   *  only its columns, by the names the table shows. */
  simple?: boolean;
}

export const ResourceFormContext = createContext<ResourceFormContext>({
  inResourceForm: false,
});

export const RESOURCE_FORM_CONTEXT_VALUE = {
  inResourceForm: true,
} as ResourceFormContext;

export const SIMPLE_FORM_CONTEXT_VALUE: ResourceFormContext = {
  inResourceForm: true,
  simple: true,
};

export function useResourceFormContext() {
  return useContext(ResourceFormContext);
}
