import { core, Datatype, type PropertySpec, type SchemaSpec } from '@tomic/lib';

export const syncableNameProperty: PropertySpec = {
  subject: core.properties.name,
  shortname: 'name',
  name: 'Name',
  description: 'The name of a thing or person.',
  datatype: Datatype.STRING,
};

/** Stored on the installation, so its identity survives renaming and moving. */
export const syncablePlatformSchema = (): SchemaSpec => ({
  properties: [
    syncableNameProperty,
    {
      shortname: 'builtin-app',
      name: 'Built-in app',
      description: 'A registered app delivered by this Atomic Server release.',
      datatype: Datatype.STRING,
    },
    {
      shortname: 'syncable-legacy-accounts',
      name: 'Legacy Accounts container',
      description:
        'Installation-owned compatibility data retained after moving source roots directly under the App.',
      datatype: Datatype.ATOMIC_URL,
    },
    {
      shortname: 'syncable-api-document',
      name: 'Integration API description',
      description:
        'Public composed OpenAPI metadata saved from the configured integration catalog.',
      datatype: Datatype.JSON,
    },
    {
      shortname: 'syncable-api-selection',
      name: 'Integration API selection',
      description:
        'Public catalog consumer selections for the saved API description.',
      datatype: Datatype.JSON,
    },
    {
      shortname: 'syncable-platform-setup',
      name: 'Integration connection manager',
      description:
        'A native provider setup resource accessed from Apps rather than the drive tree.',
      datatype: Datatype.BOOLEAN,
    },
    {
      shortname: 'syncable-principal-app-index',
      name: 'Principal App index',
      description:
        'Native lookup hint for validated principal Apps; registrations remain authoritative.',
      datatype: Datatype.JSON,
    },
    {
      shortname: 'syncable-principal-app-key',
      name: 'Principal App registration key',
      description:
        'Native-only typed principal installation identity; independent of physical location.',
      datatype: Datatype.STRING,
    },
    {
      shortname: 'syncable-principal-app-ready',
      name: 'Principal App registration complete',
      description:
        'Native recovery marker written after promotion reaches its drive destination.',
      datatype: Datatype.BOOLEAN,
    },
    {
      shortname: 'syncable-principal-app-target',
      name: 'Registered principal App',
      description:
        'Native-only registration target retained across same-drive moves.',
      datatype: Datatype.ATOMIC_URL,
    },
    {
      shortname: 'syncable-platform-index',
      name: 'Connected platform tables',
      description:
        'Drive-owned lookup of platform identity to Atomic table, independent of parent path.',
      datatype: Datatype.JSON,
    },
    {
      shortname: 'syncable-platform-id',
      name: 'Syncable platform ID',
      description:
        'Platform identifier in the selected integration proxy catalog.',
      datatype: Datatype.STRING,
    },
    {
      shortname: 'syncable-proxy-origin',
      name: 'Integration proxy origin',
      description: 'The HTTPS origin of the proxy describing this platform.',
      datatype: Datatype.STRING,
    },
  ],
  classes: [
    {
      shortname: 'syncable-principal-app-registration',
      name: 'Principal App registration',
      description:
        'Native uniqueness registration outside any integration iframe write root.',
      recommends: [
        'syncable-principal-app-key',
        'syncable-principal-app-target',
      ],
    },
    {
      shortname: 'syncable-account',
      name: 'Syncable account',
      description:
        'A connected account through which remote collection instances can be discovered.',
      recommends: ['name'],
    },
  ],
});

/**
 * Stable *installation* identity, independent of the display name.
 *
 * The drive is part of the lookup scope, not the key, and one provider from
 * two separately configured proxies must not silently share credentials.
 */
export function platformLocalId(proxyOrigin: string, platform: string): string {
  const origin = new URL(proxyOrigin);
  if (origin.origin !== proxyOrigin)
    throw new Error('The integration proxy must be an origin');
  if (!/^[a-z0-9-]{1,80}$/.test(platform))
    throw new Error('Invalid integration platform ID');

  return `syncables:platform:${encodeURIComponent(proxyOrigin)}:${platform}`;
}
