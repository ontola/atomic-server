// @wc-ignore-file
import { Agent, core, JSCryptoProvider, Store } from '@tomic/react';
import type { Resource } from '@tomic/react';
import { vi } from 'vitest';
import { bootstrap } from '../../../../bootstrap';
import { viewSession } from '@helpers/extensions/viewSession';
import { ALL_MEMBERS_CAP, parseViewQuery } from '@helpers/extensions/viewQuery';
import {
  appChanges,
  handleRequest,
  isWithinApp,
} from '../../../AppPage/hostStore';
import type { HostRequest } from '../../../AppPage/hostStore';
import { instantiateTemplate } from '../../instantiate';
import { planTemplate, type TemplateDefinition } from '../../model';

/** Builds a starter in a real store that keeps everything in memory. */
export async function buildStarter(starter: TemplateDefinition) {
  const store = new Store({
    serverUrl: 'https://example.com',
    connect: false,
    inMemory: true,
  });
  bootstrap(store);
  store.injectFetch(async input => {
    throw new Error(`Unexpected request: ${input}`);
  });
  const keys = await Agent.generateKeyPair();
  store.setAgent(
    new Agent(
      new JSCryptoProvider(keys.privateKey),
      `did:ad:agent:${keys.publicKey}`,
    ),
  );
  const drive = (await store.createDrive('Test drive', { unhosted: true }))
    .subject;
  const made = await instantiateTemplate(store, planTemplate(starter), {
    drive,
    parent: drive,
  });

  return { store, drive, ...made };
}

export type BuiltStarter = Awaited<ReturnType<typeof buildStarter>>;

/** The rows of a table of the starter, as stored now. */
export const rowsIn = ({ store, tables }: BuiltStarter, key: string) =>
  [...store.resources.values()].filter(
    r =>
      r.get(core.properties.parent) === tables[key].tableSubject &&
      r.hasClasses(tables[key].classSubject),
  );

/** A row as plain values: `name`, and each column by its shortname. */
export function valuesOf(
  { store, tables }: BuiltStarter,
  key: string,
  row: Resource,
) {
  const values: Record<string, unknown> = {
    name: row.get(core.properties.name),
  };

  for (const property of Object.values(tables[key].columns)) {
    const shortname = store
      .getResourceLoading(property)
      .get(core.properties.shortname) as string;
    values[shortname] = row.get(property);
  }

  return values;
}

type View = (context: { root: HTMLElement; store: unknown }) => Promise<void>;

/** A `before` that refuses these operations. */
export const refusing =
  (reason: string, ...ops: string[]) =>
  (op: string) => {
    if (ops.includes(op)) throw new Error(reason);
  };

/**
 * Opens an app of the starter the way the app page does: the frame's own client
 * (`viewClient.js`) talks to the page's `handleRequest`, over a pretend port.
 */
export async function openStarterApp(
  { store, drive, subjects }: BuiltStarter,
  key: string,
  view: View,
  opts: {
    locale?: string;
    /** Runs before the host answers: throw to refuse, or wait. */
    before?: (op: string) => unknown;
  } = {},
) {
  const app = subjects[key];
  const changes = appChanges(store, drive, app);
  const listeners: Array<(event: { data: unknown }) => void> = [];
  const tell = (data: unknown) =>
    listeners.forEach(listener => listener({ data: structuredClone(data) }));
  const requests: string[] = [];
  const opened: string[] = [];
  const watched = new Set<string>();

  const answer = async (request: HostRequest) => {
    await opts.before?.(request.op);

    switch (request.op) {
      case 'environment':
        return { locale: opts.locale ?? 'en', placement: 'page' };
      case 'openResource':
        opened.push(request.subject!);

        return true;
      case 'subscribe':
        watched.add(request.subject!);

        return true;

      // Without a local database a collection here is empty, so this answers a
      // `parent` query with the host's own limits.
      case 'query': {
        const query = parseViewQuery({ ...request });
        const children = [...store.resources.values()]
          .filter(r => r.get(query.property!) === query.value)
          .map(r => r.subject);

        return query.page === undefined
          ? children.slice(0, ALL_MEMBERS_CAP)
          : children.slice(
              query.page * query.pageSize,
              (query.page + 1) * query.pageSize,
            );
      }

      // Deleting needs the local database too.
      case 'destroy':
        if (!(await isWithinApp(store, request.subject!, app)))
          throw new Error('Outside the app');
        store.removeResource(request.subject!);

        return { subject: request.subject };

      default:
        return handleRequest(
          store,
          app,
          drive,
          request,
          undefined,
          undefined,
          changes,
        );
    }
  };

  const port = {
    addEventListener: (_: string, listener: (typeof listeners)[number]) =>
      listeners.push(listener),
    start: () => {},
    postMessage: (message: {
      type: string;
      id: number;
      op: string;
      args: object;
    }) => {
      if (message.type !== 'atomic.view.request') return;
      requests.push(message.op);
      const { id, op, args } = structuredClone(message);
      const session = viewSession(
        { post: tell } as Parameters<typeof viewSession>[0],
        id,
      );
      answer({ ...args, __atomic: true, id, op }).then(
        result => session.post({ result }),
        (error: Error) => session.post({ error: error.message }),
      );
    },
  };
  vi.stubGlobal('__atomicHostPort', Promise.resolve(port));
  vi.resetModules();
  // @ts-expect-error The frame's client is plain JS.
  const client = await import('../../../AppPage/viewClient.js');
  const root = document.createElement('div');
  document.body.replaceChildren(root);
  // Not awaited, so a test can look at the app while it loads.
  const ready = view({ root, store: client.store });

  return {
    root,
    ready,
    store: client.store,
    requests,
    opened,
    watched,
    /** Tells the app that something it watches changed. */
    changed: (subject: string) =>
      tell({ type: 'atomic.view.change', version: 1, subject }),
    text: () => root.querySelector('div')?.textContent ?? '',
    button: (label: string | RegExp) => {
      const found = [...root.querySelectorAll('button')].find(b =>
        typeof label === 'string'
          ? b.textContent === label
          : label.test(b.textContent ?? ''),
      );
      if (!found) throw new Error(`No button ${label} in: ${root.innerHTML}`);

      return found;
    },
  };
}
