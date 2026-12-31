import { core, dataBrowser, forms, unknownSubject } from '@tomic/react';
import {
  createRowClass,
  resolveOntologyParent,
} from '@tomic/table-page/TablePage/createTableFromSpec';
import { addToOntology } from '@tomic/resource-ui/helpers/addToOntology';
import { keepQueued } from '../../../../hooks/useCreateAndNavigate';
import type { BasicInstanceHandler } from '../useNewResourceUI';

/** Open the builder with a selected title, like a new document. */
export const createForm: BasicInstanceHandler = async (
  parent,
  createAndNavigate,
  { store, settings: { drive }, options },
) => {
  const name = 'Form';
  const ontologyParent = await resolveOntologyParent(store, drive);
  const dataClass = await createRowClass(store, {
    parent: ontologyParent,
    tableName: name,
    rowName: 'Response',
  });
  await addToOntology(
    store,
    drive,
    ontologyParent === drive ? unknownSubject : ontologyParent,
    dataClass,
  ).catch(keepQueued);

  // The target table is required on the first form commit, before there is a
  // form to put it under. It waits under its own class: next to the form it
  // would show in the sidebar for a moment and count as a table of the user's.
  const table = await store.newResource({
    parent: dataClass.subject,
    isA: dataBrowser.classes.table,
    propVals: {
      [core.properties.name]: name,
      [core.properties.classtype]: dataClass.subject,
    },
  });
  await table.save().catch(keepQueued);

  await createAndNavigate(
    forms.classes.form,
    {
      [core.properties.name]: name,
      [forms.properties.formDataClass]: dataClass.subject,
      [forms.properties.formTargetTable]: table.subject,
      [forms.properties.formPages]: [],
      [forms.properties.formOwnsSchema]: true,
    },
    {
      parent,
      skipNavigation: options?.skipNavigation,
      onCreated: async form => {
        await table.set(core.properties.parent, form.subject);
        await table.save().catch(keepQueued);

        const page = await store.newResource({
          parent: form.subject,
          isA: forms.classes.formPage,
          propVals: {
            [core.properties.name]: 'Page 1',
            [forms.properties.formFields]: [],
          },
        });
        await page.save().catch(keepQueued);
        await form.set(forms.properties.formPages, [page.subject]);
        await form.save().catch(keepQueued);
        options?.onCreated?.(form);
      },
    },
  );
};
