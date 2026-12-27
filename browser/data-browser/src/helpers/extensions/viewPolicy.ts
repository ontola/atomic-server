// @wc-ignore-file
import { canonicalizeScheme } from '@tomic/lib';
import { core, server, urls, type Resource, type Store } from '@tomic/react';
import { sameAgentKey } from '../verifyAgentSecret';

/** Host-selected, never accepted from iframe request arguments. */
export interface ViewPolicy {
  kind: 'app' | 'packaged';
  root: string;
  /** More places it may read, with everything below them. */
  readRoots?: string[];
  /**
   * The view's own agent. A resource whose `write` (or an ancestor's) names it
   * is writable too: that is how a person grants an app a table outside its
   * subtree, by adding it as a tab there. `write` and `read` make it readable.
   */
  agent?: string;
}

/** Who may reach a resource, and where it is. */
export const RIGHTS: string[] = [
  core.properties.write,
  core.properties.read,
  core.properties.parent,
];

/** What a person approved when they installed an app. */
export const INSTALLED: string[] = [
  server.properties.pluginAgent,
  server.properties.release,
  server.properties.releaseId,
  server.properties.grants,
  server.properties.installationStatus,
];

/** Whether `writers` (a `write` value) names `agent`, in either spelling. */
export function namesAgent(writers: unknown, agent: string): boolean {
  return (
    Array.isArray(writers) &&
    writers.some(
      writer => typeof writer === 'string' && sameAgentKey(writer, agent),
    )
  );
}

/**
 * Whether a view may read or write `subject`: it is the view's root or below
 * it, or the rights of the resource or an ancestor name the view's agent. What
 * the public may read, a view may too. Throws when an ancestor cannot be read.
 * Actual writes retain their existing signing identity.
 */
export async function canViewAccess(
  store: Pick<Store, 'getResource'>,
  subject: string,
  policy: ViewPolicy,
  access: 'read' | 'write',
): Promise<boolean> {
  const reading = access === 'read';
  const roots = [policy.root, ...(reading ? (policy.readRoots ?? []) : [])].map(
    canonicalizeScheme,
  );
  const maxDepth = policy.kind === 'app' && !reading ? 12 : Infinity;
  const seen = new Set<string>();
  let current: string | undefined = subject;

  for (let depth = 0; current && depth < maxDepth; depth++) {
    const id = canonicalizeScheme(current);
    if (seen.has(id)) return false;
    seen.add(id);
    if (roots.includes(id)) return true;
    const resource: Resource = await store.getResource(current);
    if (resource.error) throw resource.error;

    const readers = resource.get(core.properties.read);

    // Rights that name the agent: a grant.
    if (
      policy.agent &&
      (namesAgent(resource.get(core.properties.write), policy.agent) ||
        (reading && namesAgent(readers, policy.agent)))
    )
      return true;

    if (
      reading &&
      Array.isArray(readers) &&
      readers.includes(urls.instances.publicAgent)
    )
      return true;

    const parent = resource.get(core.properties.parent);
    current = typeof parent === 'string' ? parent : undefined;
  }

  return false;
}
