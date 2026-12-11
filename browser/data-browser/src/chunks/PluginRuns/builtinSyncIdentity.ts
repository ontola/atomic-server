// @wc-ignore-file
import {
  canonicalValue,
  sourceKey,
  sourceConfigFingerprint,
  type SourceKeyInput,
} from '../../helpers/syncableMetadata/sourceKey.js';

export {
  canonicalValue,
  principalIdentity,
  sourceKey,
  sourceConfigFingerprint,
  type SourceKeyInput,
  type SyncablePrincipal,
} from '../../helpers/syncableMetadata/sourceKey.js';
import type {
  BoundCollection,
  CollectionNavigation,
  EntityIdentity,
} from 'syncables/browser';

export type CanonicalEntityIdentity = EntityIdentity;
type Scope = Pick<SourceKeyInput, 'proxyOrigin' | 'platform' | 'principal'>;

export interface FlatIdentityAlias {
  canonicalSourceKey: string;
  canonicalConfig?: Record<string, unknown>;
  entityTableSourceKey?: string;
  subject: string;
  previousSourceKey?: string;
  localId?: string;
  sourceConfigFingerprint?: string;
  previousParent?: string;
  reparentToLogicalParent?: boolean;
}

/** A nested collection's transport address may change; its declared relationship does not. */
export function collectionIdentity(
  bound?: Pick<BoundCollection, 'collection' | 'resource' | 'pathParams'>,
  navigation?: Pick<CollectionNavigation, 'collection' | 'resource'> & {
    reference?: string;
    link?: string;
  },
): Record<string, unknown> {
  if (navigation)
    return {
      name: navigation.collection,
      resource: navigation.resource,
      reference: navigation.reference,
      link: navigation.link,
    };

  if (!bound) throw new Error('The collection has no source binding');

  return {
    name: bound.collection,
    resource: bound.resource,
    context: bound.pathParams,
  };
}

/** The library key contains only declared canonical identity context and preserves JSON types. */
export function entitySourceKey({
  entityIdentity,
  proxyOrigin,
  platform,
  principal,
}: Scope & { entityIdentity: EntityIdentity }): string {
  if (
    !entityIdentity ||
    typeof entityIdentity.key !== 'string' ||
    !entityIdentity.key ||
    typeof entityIdentity.resource !== 'string' ||
    !entityIdentity.resource
  )
    throw new Error('The record has no canonical entity identity');

  return sourceKey({
    proxyOrigin,
    platform,
    principal,
    version: 3,
    kind: 'record',
    resource: entityIdentity.resource,
    entityIdentityHash: sourceConfigFingerprint(entityIdentity.key),
  });
}

export function entityTableKey({
  resource,
  proxyOrigin,
  platform,
  principal,
}: Scope & { resource: string }): string {
  return sourceKey({
    proxyOrigin,
    platform,
    principal,
    version: 3,
    kind: 'collection',
    resource,
  });
}

/** A saved View's identity remains bounded even for a deep fanout definition. */
export function ruleSourceKey(tableKey: string, ruleKey: string): string {
  if (
    typeof tableKey !== 'string' ||
    !tableKey ||
    typeof ruleKey !== 'string' ||
    !ruleKey
  )
    throw new Error('The saved filter has no durable source identity');

  return JSON.stringify(
    canonicalValue({
      version: 3,
      kind: 'rule',
      tableKeyHash: sourceConfigFingerprint(tableKey),
      ruleKeyHash: sourceConfigFingerprint(ruleKey),
    }),
  );
}
