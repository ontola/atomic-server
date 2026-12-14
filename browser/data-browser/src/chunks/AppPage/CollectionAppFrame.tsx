import { useEffect, useRef, useState, type ReactNode } from 'react';
import { core, StoreEvents } from '@tomic/lib';
import { useStore } from '@tomic/react';
import { isViewRequest } from '@tomic/plugin';
import { Button } from '@tomic/ui/components/Button';
import { LoaderBlock } from '@tomic/ui/components/Loader';
import { FrameBridge } from '@helpers/extensions/FrameBridge';
import { forwardViewKey } from '@components/HostUI/hostUI';
import { useLocale } from '@components/LocaleContext';
import {
  useCreateThemeVars,
  useFrameColorScheme,
} from '@views/PluginView/useCreateThemeVars';
import type {
  CollectionViewBundle,
  CollectionViewHost,
} from '@tomic/resource-ui/collectionView';

import resetCss from '../../reset.css?raw';
import shell from '../../../../../server/src/handlers/collection_frame.html.txt?raw';
import frameUrl from 'virtual:collection-frame-url';
import {
  VIEW_CLIENT_SOURCE,
  frameCsp,
  newFrameNonce,
} from './appFrameDocument';
import { useRelatedResourceReadState } from '@tomic/resource-ui/helpers/relatedResources';
import { createCollectionRelations } from './collectionRelations';
import { collectionRequest } from './collectionHost';

export interface CollectionAppFrameProps {
  bundle: CollectionViewBundle;
  collectionView: CollectionViewHost;
  onFallback(): void;
  overlay?: ReactNode;
}

const changed = { type: 'atomic.collection.changed' };
const MAX_BUNDLE_BYTES = 5 * 1024 * 1024;

async function fetchVerifiedBundle(
  bundle: CollectionViewBundle,
  signal: AbortSignal,
): Promise<string> {
  const response = await fetch(bundle.url, {
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    signal,
  });

  if (!response.ok) throw new Error('Could not fetch the collection view.');

  if (
    !response.body ||
    Number(response.headers.get('content-length')) > MAX_BUNDLE_BYTES
  ) {
    throw new Error('The collection view bundle is too large.');
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let next = await reader.read();

  while (!next.done) {
    size += next.value.byteLength;

    if (size > MAX_BUNDLE_BYTES) {
      await reader.cancel();
      throw new Error('The collection view bundle is too large.');
    }

    chunks.push(next.value);
    next = await reader.read();
  }

  const bytes = new Uint8Array(size);
  let offset = 0;

  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const hex = Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join(
    '',
  );

  if (hex !== bundle.sha256)
    throw new Error('Collection view integrity check failed.');

  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

function localShell(): string {
  const nonce = newFrameNonce();

  return shell
    .replace('__ATOMIC_FRAME_NONCE__', nonce)
    .replace(
      '<head>',
      `<head><meta http-equiv="Content-Security-Policy" content="${frameCsp(nonce)}">`,
    );
}

/** AppFrame's collection profile. Its port only answers collection requests. */
export function CollectionAppFrame({
  bundle,
  collectionView,
  onFallback,
  overlay,
}: CollectionAppFrameProps) {
  const store = useStore();
  const [source, setSource] = useState<string>();
  const [problem, setProblem] = useState<string>();
  const [rendered, setRendered] = useState(false);
  const [srcDoc] = useState(() => (store.noServer ? localShell() : undefined));
  const frame = useRef<HTMLIFrameElement>(null);
  const bridge = useRef<FrameBridge | undefined>(undefined);
  const port = useRef<MessagePort | undefined>(undefined);
  const context = useRef(collectionView);
  const { locale } = useLocale();
  const localeRef = useRef(locale);
  const readCounts = useRelatedResourceReadState();
  const readCountsRef = useRef(readCounts);
  const related = collectionView.readOnly ? undefined : bundle.related;

  useEffect(() => {
    readCountsRef.current = readCounts;
    if (related) port.current?.postMessage(changed);
  }, [related, readCounts]);
  const stylesheet = useCreateThemeVars();
  const colorScheme = useFrameColorScheme();

  useEffect(() => {
    context.current = collectionView;
    localeRef.current = locale;
    port.current?.postMessage(changed);
  }, [collectionView, locale]);

  useEffect(() => {
    const controller = new AbortController();
    fetchVerifiedBundle(bundle, controller.signal).then(
      result => {
        if (!controller.signal.aborted) setSource(result);
      },
      (error: Error) => {
        if (!controller.signal.aborted) setProblem(error.message);
      },
    );

    return () => controller.abort();
  }, [bundle]);

  useEffect(() => {
    const element = frame.current;
    if (source === undefined || !element || problem) return;
    let active = true;
    const agent = store.getAgent();
    const isActive = () => active && store.getAgent() === agent;
    let started = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let queue = Promise.resolve();
    const startup = setTimeout(
      () => setProblem('The collection view did not start.'),
      15_000,
    );

    const invalidate = () => {
      if (!port.current || timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        port.current?.postMessage(changed);
      }, 50);
    };

    const relations = createCollectionRelations(
      store,
      related,
      () => readCountsRef.current,
    );
    let relatedReads = Promise.resolve();

    const onResource = (resource: CollectionViewHost['table']) => {
      const current = context.current;
      if (
        relations.matches(resource) ||
        resource.subject === current.table.subject ||
        resource.subject === current.tableClass.subject ||
        resource.subject === current.view ||
        resource.get(core.properties.parent) === current.table.subject ||
        current.properties.some(
          property => property.subject === resource.subject,
        )
      )
        invalidate();
    };

    const finishStartup = () => clearTimeout(startup);
    const transport = new FrameBridge(
      element,
      () => undefined,
      '',
      window,
      () => {
        if (started || !element.contentWindow) return;
        started = true;
        const channel = new MessageChannel();
        port.current = channel.port1;

        channel.port1.onmessage = ({ data }: MessageEvent<unknown>) => {
          if (!isActive()) return;
          if (!context.current.readOnly && forwardViewKey(element, data))
            return;

          if (typeof data === 'object' && data !== null && 'type' in data) {
            if (data.type === '__atomic_plugin_rendered') {
              finishStartup();
              setRendered(true);

              return;
            }

            if (data.type === '__atomic_plugin_error') {
              finishStartup();
              setProblem(
                'message' in data
                  ? String(data.message)
                  : 'The collection view failed.',
              );

              return;
            }
          }

          if (!isViewRequest(data)) return;
          const { id, op, args } = data;

          // Serialize mutations from this frame. Snapshot reads don't block interaction.
          const answer = async () => {
            if (!isActive()) return;
            const response = { type: 'atomic.view.response', version: 1, id };

            if (op !== 'collection') {
              channel.port1.postMessage({
                ...response,
                error: 'This API is unavailable in a collection view.',
              });

              return;
            }

            const current = context.current;
            const isRelatedRead =
              !current.readOnly &&
              (args.action === 'related' || args.action === 'relatedSummary');
            const sameCollection = () =>
              isActive() && context.current.collection === current.collection;
            const request = isRelatedRead
              ? relations.read(current, args, sameCollection)
              : collectionRequest(
                  store,
                  current,
                  args,
                  current.readOnly ? sameCollection : isActive,
                  localeRef.current,
                  (x, y) => {
                    if (
                      !Number.isFinite(x) ||
                      !Number.isFinite(y) ||
                      x < 0 ||
                      y < 0 ||
                      x > element.clientWidth ||
                      y > element.clientHeight
                    )
                      return;
                    const rect = element.getBoundingClientRect();

                    return { x: rect.left + x, y: rect.top + y };
                  },
                );

            return request.then(
              result => {
                if (!isActive()) return;

                if ((isRelatedRead || current.readOnly) && !sameCollection()) {
                  channel.port1.postMessage({
                    ...response,
                    error: 'The active collection changed.',
                  });

                  return;
                }

                const projected =
                  args.action === 'snapshot' &&
                  related &&
                  result &&
                  typeof result === 'object'
                    ? { ...result, related: Object.keys(related) }
                    : result;
                channel.port1.postMessage({ ...response, result: projected });
                if (
                  !isRelatedRead &&
                  args.action !== 'snapshot' &&
                  args.action !== 'setPresence' &&
                  !(args.action === 'dashboard' && args.command === 'slots')
                )
                  invalidate();
              },
              (error: Error) => {
                if (isActive())
                  channel.port1.postMessage({
                    ...response,
                    error: error.message,
                  });
              },
            );
          };

          if (args.action === 'snapshot') void answer();
          else if (
            args.action === 'related' ||
            args.action === 'relatedSummary'
          )
            relatedReads = relatedReads.then(answer);
          else queue = queue.then(answer);
        };

        element.contentWindow.postMessage(
          {
            type: '__atomic_collection_start',
            client: VIEW_CLIENT_SOURCE,
            source,
          },
          '*',
          [channel.port2],
        );
      },
    );
    bridge.current = transport;
    element.contentWindow?.postMessage(
      { type: '__atomic_collection_probe' },
      '*',
    );

    const unsubscribers = [
      store.on(StoreEvents.ResourceUpdated, onResource),
      store.on(StoreEvents.ResourceSaved, resource => {
        if (relations.matches(resource)) invalidate();
      }),
      store.on(StoreEvents.ResourceManuallyCreated, onResource),
      store.on(StoreEvents.ResourceRemoved, invalidate),
      store.on(StoreEvents.AgentChanged, () => {
        if (!isActive()) setProblem('Reopen the view after changing accounts.');
      }),
    ];

    return () => {
      active = false;
      if (!context.current.readOnly)
        context.current.presence?.setActiveCard(undefined);
      finishStartup();
      clearTimeout(timer);
      for (const unsubscribe of unsubscribers) unsubscribe();
      transport.close();
      bridge.current = undefined;
      port.current?.close();
      port.current = undefined;
    };
  }, [source, store, problem, related]);

  useEffect(() => {
    bridge.current?.setStyle(`${resetCss}\n${stylesheet}`, colorScheme);
  }, [source, stylesheet, colorScheme]);

  if (problem) {
    return (
      <div role='status'>
        <p>{problem}</p>
        <Button onClick={onFallback} data-testid='collection-view-fallback'>
          Open built-in view
        </Button>
      </div>
    );
  }

  return (
    <>
      {!rendered && <LoaderBlock />}
      {rendered && overlay}
      {source !== undefined && (
        <iframe
          ref={frame}
          title='Collection view'
          data-testid='collection-view-frame'
          sandbox='allow-scripts'
          srcDoc={srcDoc}
          src={srcDoc ? undefined : frameUrl}
          style={{
            border: 0,
            width: '100%',
            height: '100%',
            visibility: rendered ? 'visible' : 'hidden',
          }}
        />
      )}
    </>
  );
}
