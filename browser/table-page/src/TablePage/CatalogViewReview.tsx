import type { Property, Resource } from '@tomic/react';
import { useState } from 'react';
import { ConfirmationDialog } from '@tomic/resource-ui/components/ConfirmationDialog';
import { Button } from '@tomic/ui/components/Button';
import { BasicSelect } from '@tomic/ui/components/forms/BasicSelect';
import { usePropertyTitles } from './helpers/usePropertyTitles.js';
import {
  bindingColumns,
  validViewBindings,
  type ViewManifest,
  type ViewRendererReference,
  type ViewBindingSubjects,
} from './viewCatalog.js';
import { resolveViewBundle } from './viewBundle.js';

interface Props {
  table: Resource;
  columns: Property[];
  manifest: ViewManifest;
  catalogUrl: string;
  onClose(): void;
  onConfirm(renderer: ViewRendererReference): void;
}

/** All entry points stop here. Neither a shared link nor an assistant can
 * choose a module URL, create columns or start a renderer by itself. */
export function CatalogViewReview({
  table,
  columns,
  manifest,
  catalogUrl,
  onClose,
  onConfirm,
}: Props) {
  const titles = usePropertyTitles(columns);
  const [selected, setSelected] = useState<ViewBindingSubjects>({});
  const bundle = resolveViewBundle(catalogUrl, manifest.bundle);
  const bindings: ViewBindingSubjects = {};
  const roles = Object.keys(manifest.bindings).map(role => {
    const choices = bindingColumns(manifest, role, columns);
    const chosen =
      selected[role] ?? (choices.length === 1 ? choices[0].subject : '');
    if (chosen) bindings[role] = chosen;

    return { role, choices, chosen };
  });
  const valid = validViewBindings(manifest, columns, bindings);

  return (
    <ConfirmationDialog
      show
      title={manifest.name}
      confirmLabel='Add view'
      confirmDisabled={!valid || !bundle}
      onCancel={onClose}
      onConfirm={() => {
        if (valid && bundle)
          onConfirm({
            id: manifest.id,
            version: bundle.version,
            url: bundle.url,
            sha256: bundle.sha256,
            bindings,
          });
        onClose();
      }}
    >
      <ViewAccess table={table} />
      {roles.map(({ role, choices, chosen }) => (
        <label key={role}>
          {role.charAt(0).toUpperCase() + role.slice(1)}
          <BasicSelect
            value={chosen}
            onChange={event =>
              setSelected({ ...selected, [role]: event.target.value })
            }
          >
            <option value=''>Choose a column</option>
            {choices.map(({ subject, shortname }) => (
              <option key={subject} value={subject}>
                {titles.get(subject) || shortname}
              </option>
            ))}
          </BasicSelect>
        </label>
      ))}
      <small>
        {new URL(catalogUrl).host} · {bundle?.version}
      </small>
    </ConfirmationDialog>
  );
}

function ViewAccess({ table }: { table: Resource }) {
  return (
    <p>
      This view can read row titles and IDs (subjects) in{' '}
      <strong>{table.title}</strong>, along with the IDs and values of the
      selected fields. It cannot change your data.
    </p>
  );
}

export function OpenCatalogView({
  table,
  name,
  host,
  fields,
  approve,
}: {
  table: Resource;
  name: string;
  host: string;
  fields: Property[];
  approve: () => void;
}) {
  const titles = usePropertyTitles(fields);

  return (
    <div>
      <p>
        <strong>{name}</strong> · {host}
      </p>
      <ViewAccess table={table} />
      <p>{[...titles.values()].join(', ')}</p>
      <Button onClick={approve}>Open view</Button>
    </div>
  );
}
