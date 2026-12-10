// @wc-ignore-file
import { isHttpsOrLoopback } from '@helpers/runtimeSetting';
import {
  principalIdentity,
  sourceKey,
  type SyncablePrincipal,
} from './sourceKey';

export const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
export const text = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 65_536;

export interface SyncableSourceKeyV2 {
  version: 2;
  proxyOrigin: string;
  platform: string;
  kind: 'principal' | 'collection' | 'record';
  principal: SyncablePrincipal;
  collection?: Record<string, unknown>;
  parentSourceKeyHash?: string;
  remoteId?: string | number;
  resource?: never;
  entityIdentityHash?: never;
}
export interface SyncableSourceKeyV3 {
  version: 3;
  proxyOrigin: string;
  platform: string;
  kind: 'collection' | 'record';
  principal: SyncablePrincipal;
  resource: string;
  entityIdentityHash?: string;
  collection?: never;
  parentSourceKeyHash?: never;
  remoteId?: never;
}
export type SyncableSourceKey = SyncableSourceKeyV2 | SyncableSourceKeyV3;
export interface LegacySyncableSourceKey {
  version: 1;
  proxyOrigin: string;
  platform: string;
  kind: string;
  identity: string;
  collection: string;
  connectionId?: string;
}

export function origin(value: unknown): string {
  if (!text(value)) throw new Error('Invalid Sync proxy origin');
  const url = new URL(value);
  if (url.origin !== value || !isHttpsOrLoopback(url))
    throw new Error('Invalid Sync proxy origin');

  return value;
}

export function platform(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-z0-9-]{1,80}$/.test(value))
    throw new Error('Invalid Sync platform');

  return value;
}

export function principal(value: unknown): SyncablePrincipal {
  if (
    !record(value) ||
    !['public', 'authenticated'].includes(String(value.kind))
  )
    throw new Error('Invalid Sync principal');

  if (value.kind === 'public') {
    if (Object.keys(value).some(key => key !== 'kind'))
      throw new Error('Invalid Public principal');

    return { kind: 'public' };
  }

  if (value.clientContext !== undefined && !text(value.clientContext))
    throw new Error('Invalid Sync client context');
  const identity = principalIdentity(value);
  const namespace = new URL((identity as { namespace: string }).namespace);
  if (
    namespace.protocol !== 'https:' ||
    namespace.username ||
    namespace.password ||
    namespace.search ||
    namespace.hash
  )
    throw new Error('Invalid principal namespace');

  return identity;
}

export function parseSyncableSourceKey(
  raw: unknown,
): SyncableSourceKey | LegacySyncableSourceKey {
  if (!text(raw)) throw new Error('Invalid Sync source binding');
  const value: unknown = JSON.parse(raw);

  if (Array.isArray(value)) {
    if (
      ![5, 6].includes(value.length) ||
      !value.every((entry, index) =>
        index === 4 ? typeof entry === 'string' : text(entry),
      )
    )
      throw new Error('Invalid legacy Sync source binding');

    return {
      version: 1,
      proxyOrigin: origin(value[0]),
      platform: platform(value[1]),
      kind: value[2],
      identity: value[3],
      collection: value[4],
      ...(value[5] ? { connectionId: value[5] } : {}),
    };
  }

  if (record(value) && value.version === 3) {
    const hash = value.entityIdentityHash;
    if (
      !['collection', 'record'].includes(String(value.kind)) ||
      !text(value.resource) ||
      (value.kind === 'record'
        ? typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)
        : hash !== undefined)
    )
      throw new Error('Invalid flat Sync source binding');
    const result = {
      version: 3 as const,
      proxyOrigin: origin(value.proxyOrigin),
      platform: platform(value.platform),
      principal: principal(value.principal),
      kind: value.kind,
      resource: value.resource,
      ...(hash === undefined ? {} : { entityIdentityHash: hash }),
    } as SyncableSourceKeyV3;
    if (sourceKey(result) !== raw)
      throw new Error('Invalid canonical flat Sync source binding');

    return result;
  }

  if (
    !record(value) ||
    value.version !== 2 ||
    !['principal', 'collection', 'record'].includes(String(value.kind)) ||
    (value.collection !== undefined && !record(value.collection)) ||
    value.parentSourceKey !== undefined ||
    (value.parentSourceKeyHash !== undefined &&
      (typeof value.parentSourceKeyHash !== 'string' ||
        !/^[a-f0-9]{64}$/.test(value.parentSourceKeyHash))) ||
    (value.remoteId !== undefined &&
      !(
        text(value.remoteId) ||
        (typeof value.remoteId === 'number' &&
          Number.isSafeInteger(value.remoteId))
      ))
  )
    throw new Error('Invalid Sync source binding');
  const result = {
    ...value,
    proxyOrigin: origin(value.proxyOrigin),
    platform: platform(value.platform),
    principal: principal(value.principal),
  } as unknown as SyncableSourceKey;
  if (sourceKey(result) !== raw)
    throw new Error('Invalid canonical Sync source binding');

  return result;
}
