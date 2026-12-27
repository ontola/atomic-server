import { core } from '@tomic/react';
import { sharedTermLabel } from '@tomic/resource-ui/helpers/sharedTermLabel';

/**
 * What a form of the host says in the language of the person, for the form that
 * stands in for it in a check (`checkForm.js`). A person sees "Naam", and so
 * does who tries the app.
 */
export function formTexts(properties: string[]) {
  const labels: Record<string, string> = {};

  for (const property of [core.properties.name, ...properties]) {
    const label = sharedTermLabel(property);
    if (label) labels[property] = label;
  }

  const save = 'Save';
  const cancel = 'Cancel';

  return { labels, buttons: { save, cancel } };
}
