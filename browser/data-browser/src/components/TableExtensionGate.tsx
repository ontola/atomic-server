import { lazy, useEffect, useMemo, useState, type ComponentProps } from 'react';
import {
  dataBrowser,
  findSchema,
  syncablesSchema,
  useResourceSnapshot,
  useStore,
  type Resource,
} from '@tomic/react';
import { TableExtensionContext } from '@tomic/table-page/TablePage/TableExtension';
import { getTableDrive } from '@tomic/table-page/TablePage/tableDrive';
import { useRequestedTableView } from '@tomic/table-page/TablePage/useRequestedTableView';
import { LoaderBlock } from '@tomic/ui/components/Loader';
import {
  collectionViewProperty,
  sourceConfigProperty,
} from '../helpers/tableExtensionProperties';

type Props = ComponentProps<
  NonNullable<React.ContextType<typeof TableExtensionContext>>
>;

const SyncableTableExtension = lazy(() =>
  import('../chunks/PluginRuns/SyncableTableExtension').then(module => ({
    default: module.SyncableTableExtension,
  })),
);

const noExtension = {};
const tableSchema = {
  properties: [collectionViewProperty, sourceConfigProperty],
  classes: [],
};

/** Legacy drives store the same JSON under drive-specific property subjects. */
function hasLegacyTableMetadata(resource: Resource): boolean {
  return resource.getEntries().some(([, value]) => {
    if (!value || typeof value !== 'object' || !('version' in value))
      return false;

    return (
      value.version === 3 ||
      (value.version === 1 && 'rowClass' in value && 'columns' in value)
    );
  });
}

function LegacyTableExtension(props: Props) {
  const store = useStore();
  const drive = getTableDrive(store, props.table) ?? store.getDrive();
  const [binding, setBinding] = useState<{
    drive: string;
    properties?: string[];
  }>();
  useEffect(() => {
    if (!drive) return;
    let active = true;
    void findSchema(store, drive, tableSchema, {
      recoverUnlinked: true,
      validateLinked: true,
    }).then(
      schema => {
        if (active)
          setBinding({
            drive,
            properties: Object.values(schema.properties ?? {}),
          });
      },
      () => {
        // Let the extension report a binding error through its usual UI.
        if (active) setBinding({ drive });
      },
    );

    return () => {
      active = false;
    };
  }, [store, drive]);
  const snapshot = useResourceSnapshot(props.table.subject);
  const eligible = useMemo(
    () =>
      binding?.properties?.some(p => snapshot.resource.get(p) !== undefined) ??
      true,
    [binding, snapshot],
  );
  if (!drive) return props.children(noExtension);
  if (binding?.drive !== drive) return <LoaderBlock />;

  return eligible ? (
    <SyncableTableExtension {...props} />
  ) : (
    props.children(noExtension)
  );
}

export function TableExtensionGate(props: Props) {
  const { table, viewSubject, embedded } = props;
  const { requested } = useRequestedTableView(table, viewSubject, embedded);
  const view = useResourceSnapshot(requested);
  const snapshot = useResourceSnapshot(table.subject);
  const kind = useMemo(
    () => view.resource.get(dataBrowser.properties.viewKind),
    [view],
  );
  const metadata = useMemo(() => {
    const resource = snapshot.resource;
    if (
      resource.get(syncablesSchema.properties['syncable-collection-view']) !==
        undefined ||
      resource.get(syncablesSchema.properties['syncable-source-config']) !==
        undefined
    )
      return 'syncables';

    return hasLegacyTableMetadata(resource) ? 'legacy' : undefined;
  }, [snapshot]);

  if (
    metadata === 'syncables' ||
    kind === 'syncables' ||
    kind === 'syncable-collection'
  )
    return <SyncableTableExtension {...props} />;
  if (metadata === 'legacy') return <LegacyTableExtension {...props} />;

  return props.children(noExtension);
}
