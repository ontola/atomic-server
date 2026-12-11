import { lazy, useEffect, useMemo, useState, type ComponentProps } from 'react';
import {
  dataBrowser,
  findSchema,
  syncablesSchema,
  useArray,
  useDrive,
  useResource,
  useResourceSnapshot,
  useString,
  useStore,
  type Resource,
  type ResourceSnapshot,
  type Store,
} from '@tomic/react';
import { TableExtensionContext } from '@tomic/table-page/TablePage/TableExtension';
import { getTableDrive } from '@tomic/table-page/TablePage/tableDrive';
import { useResourceUIHost } from '@tomic/resource-ui/ResourceUIHost';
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

// The handle inside a snapshot is mutable. Pass the snapshot to these readers so
// the production compiler keys their results on the store notification.
function tableDrive(store: Store, snapshot: ResourceSnapshot) {
  return getTableDrive(store, snapshot.resource);
}

function tableMetadata({ resource }: ResourceSnapshot) {
  if (
    resource.get(syncablesSchema.properties['syncable-collection-view']) !==
      undefined ||
    resource.get(syncablesSchema.properties['syncable-source-config']) !==
      undefined
  )
    return 'syncables';

  return hasLegacyTableMetadata(resource) ? 'legacy' : undefined;
}

function LegacyTableExtension(props: Props) {
  const store = useStore();
  const [activeDrive] = useDrive();
  const snapshot = useResourceSnapshot(props.table.subject);
  const drive = tableDrive(store, snapshot) ?? activeDrive;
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
  const { search } = useResourceUIHost();
  const [defaultView] = useString(
    table,
    dataBrowser.properties.tableDefaultView,
  );
  const [views] = useArray(table, dataBrowser.properties.tableViews);
  const requested =
    viewSubject ??
    (embedded ? undefined : search.view) ??
    defaultView ??
    views[0];
  const view = useResource(requested);
  const [kind] = useString(view, dataBrowser.properties.viewKind);
  const snapshot = useResourceSnapshot(table.subject);
  const metadata = tableMetadata(snapshot);

  if (
    metadata === 'syncables' ||
    kind === 'syncables' ||
    kind === 'syncable-collection'
  )
    return <SyncableTableExtension {...props} />;
  if (metadata === 'legacy') return <LegacyTableExtension {...props} />;

  return props.children(noExtension);
}
