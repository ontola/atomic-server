import { createContext, useContext } from 'react';

interface ResourceFormContext {
  inResourceForm: boolean;
  /** The form of a row, for somebody who knows the table and not Atomic Data:
   *  only its columns, by the names the table shows. */
  simple?: boolean;
  /** The resource that a file or item made in the form belongs to, when the
   *  form works on a draft of it that is never saved itself. */
  edits?: string;
}

export const ResourceFormContext = createContext<ResourceFormContext>({
  inResourceForm: false,
});

export const RESOURCE_FORM_CONTEXT_VALUE = {
  inResourceForm: true,
} as ResourceFormContext;

export function useResourceFormContext() {
  return useContext(ResourceFormContext);
}
