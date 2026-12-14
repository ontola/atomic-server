import type { Resource, Store } from '@tomic/react';
import { getTableDrive } from './tableDrive.js';
import type { ViewRendererReference } from './viewCatalog.js';

// A shared View can select only a pinned catalog entry. It does not carry
// another person's consent to read the selected columns on this device.
export function viewApprovalKey(
  store: Store,
  table: Resource,
  renderer: ViewRendererReference,
) {
  const agent = store.getAgent()?.subject;
  if (!agent) return;

  // Require a new decision for approvals saved before the disclosure
  // included row and property identifiers.
  return (
    'collection-view:v2:' +
    JSON.stringify([
      agent,
      getTableDrive(store, table),
      table.subject,
      renderer.id,
      renderer.version,
      renderer.url,
      renderer.sha256,
      Object.entries(renderer.bindings ?? {}).sort(([a], [b]) =>
        a.localeCompare(b),
      ),
    ])
  );
}

const session = new Set<string>();

export function rememberViewApproval(key: string) {
  try {
    globalThis.localStorage.setItem(key, '1');
  } catch {
    // Embedded hosts without web storage retain the choice for this page.
    session.add(key);
  }
}

export function hasViewApproval(key: string): boolean {
  if (session.has(key)) return true;

  try {
    return globalThis.localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}
