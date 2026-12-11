import { HostError, isViewRequest } from '@tomic/plugin';
import { viewSession } from '@helpers/extensions/viewSession';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { styled } from 'styled-components';
import {
  errorMessageFromResponse,
  signRequest,
  useCurrentAgent,
  useResource,
  useServerURL,
  useStore,
  useTitle,
} from '@tomic/react';
import { appSourceOf, readSchema, schemaValue } from '@tomic/lib';
import {
  FrameBridge,
  type FrameSession,
} from '@helpers/extensions/FrameBridge';
import {
  appChanges,
  handleRequest,
  isHostRequest,
  isWithinApp,
  assertHostProfile,
  authorizeViewWrite,
  bindHostProfile,
  type HostStoreProfile,
  type HostReply,
} from './hostStore';
import { LoaderBlock } from '@tomic/ui/components/Loader';
import { Button } from '@tomic/ui/components/Button';
import { Row } from '@tomic/ui/components/Row';
import { newContextItem, useAISidebar } from '@components/AI/AISidebarContext';
import type { AIAtomicResourceMessageContext } from '@chunks/AI/types';

import resetCss from '../../reset.css?raw';
import {
  useCreateThemeVars,
  useFrameColorScheme,
} from '@views/PluginView/useCreateThemeVars';
import { getIntegrationProxy } from '@helpers/integrationProxy';
import {
  isPlatformId,
  ProxyConnections,
  type ProxyConnection,
  type ProxyHost,
} from '@helpers/proxyConnections';
import { NO_SERVER_APP_MESSAGE } from './noServer';
import {
  VIEW_CLIENT_SOURCE,
  appFrameDocument,
  newFrameNonce,
} from './appFrameDocument';
import { appAgentOf } from './appAgent';
import { subscribeAppKeyHandover } from './appKeyHandover';
import { ConnectDialog } from './ConnectDialog';
import { answerWithoutData } from './checkBridge';
import { useHostUI } from '@components/HostUI/hostUI';
import type { ViewChanges } from '@helpers/extensions/viewApply';
import {
  CollectionAppFrame,
  type CollectionAppFrameProps,
} from './CollectionAppFrame';

/** A fixed built-in source and authority chosen by the native mounting host. */
export interface AppFrameProfile extends HostStoreProfile {
  source: string;
  proxy?: ProxyHost;
  /** Called after the existing native Connect dialog receives consent. */
  connect?: (platform: string, connectionId?: string) => Promise<string>;
  /** Native setup step before the existing host navigation operation. */
  prepareOpenResource?: (
    subject: string,
    assertCurrent: () => void,
  ) => Promise<string>;
}

/** Source authority comes from the native mount, confined to its own node. */
export function appFrameProfileSource(source: string, server: string): string {
  const url = new URL(source, server);
  if (
    url.origin !== new URL(server).origin ||
    url.username ||
    url.password ||
    url.hash
  )
    throw new Error('Built-in views must be served by this Atomic Server');

  return url.href;
}

function profileSource(profile: AppFrameProfile | undefined, server: string) {
  if (!profile) return undefined;

  try {
    return { src: appFrameProfileSource(profile.source, server) };
  } catch (reason) {
    return { problem: (reason as Error).message };
  }
}

/** Changing installation or destination must discard source tokens and pending replies. */
export function AppFrame(
  props: Parameters<typeof AppFrameSession>[0] | CollectionAppFrameProps,
) {
  if ('bundle' in props) return <CollectionAppFrame {...props} />;

  return <InstalledAppFrame {...props} />;
}

function InstalledAppFrame(props: Parameters<typeof AppFrameSession>[0]) {
  const store = useStore();
  const [actor] = useCurrentAgent();
  const [server] = useServerURL();
  const [identityRevision, setIdentityRevision] = useState(0);
  useEffect(
    () =>
      subscribeAppKeyHandover(store, recovered => {
        if (recovered.app === props.app && recovered.drive === props.drive)
          setIdentityRevision(revision => revision + 1);
      }),
    [store, props.app, props.drive],
  );

  return (
    <AppFrameSession
      key={JSON.stringify([
        props.app,
        props.drive,
        props.table,
        identityRevision,
        actor?.subject,
        props.profile?.source,
        props.profile?.context,
        props.profile ? server : undefined,
      ])}
      {...props}
    />
  );
}

/**
 * Renders an app's view, which lives in the drive rather than on the server's
 * filesystem.
 *
 * The iframe is null-origin, so it cannot sign a request for its own source —
 * the authenticated page mints it a short-lived capability instead and puts it
 * in the URL. Loading via `src` rather than `srcdoc` matters for the same
 * reason it does for installed plugins: a `srcdoc`, `blob:` or `data:` frame
 * inherits this page's CSP and the app's script would be blocked.
 *
 * A page with no server (`store.noServer`, the embedded renderer) has nothing
 * to mint a token with or to load from. There the page already holds the
 * source, so it builds the same shell as a `srcdoc` (`appFrameDocument`), whose
 * meta CSP narrows the inherited one to the server's directives. Same sandbox,
 * so the frame is still null-origin. Writing as the app and calling other apps
 * still need a server.
 */
function AppFrameSession({
  app,
  drive,
  table,
  onOutcome,
  silent,
  withoutData,
  profile,
}: {
  app: string;
  drive: string;
  /**
   * The table this app is a view of, when it is being used as one.
   *
   * Without it an app reads its own rows. With it, the same app can be
   * pointed at rows someone already has — which is the difference between an
   * app that owns its data and an app that is a way of looking at data.
   */
  table?: string;
  /**
   * Told once, when the app either finishes rendering or fails.
   *
   * This is what lets something other than a person watch an app run — the
   * check that happens right after a model writes one, before it reports
   * success.
   */
  onOutcome?: (outcome: AppOutcome) => void;
  /** Report the outcome, but do not draw the error bar. For an unattended run. */
  silent?: boolean;
  /**
   * Run the app with no access to data: its requests are answered by
   * `answerWithoutData`, never by the store. For the automatic check, which
   * runs code nobody has read yet.
   */
  withoutData?: boolean;
  profile?: AppFrameProfile;
}): React.JSX.Element {
  const store = useStore();
  const [actor] = useCurrentAgent();
  const fixed = profileSource(profile, store.getServerUrl());
  const [appSrc, setSrc] = useState<string>();
  const src = fixed?.src ?? appSrc;
  const [srcDoc, setSrcDoc] = useState<string>();
  const [entrypoint, setEntrypoint] = useState<string | null | undefined>(
    profile?.source,
  );
  const [loadProblem, setProblem] = useState<string>();
  const problem = fixed?.problem ?? loadProblem;
  const [appError, setAppError] = useState<AppError>();
  // An app asking to connect a proxy platform. Drawn by this page, not the
  // frame, so only a click the person makes here can navigate away.
  const [connectAsk, setConnectAsk] = useState<ConnectAsk>();
  const connectAskRef = useRef<ConnectAsk | undefined>(undefined);
  const [appTitle] = useTitle(useResource(app));
  const { askAI } = useAISidebar();
  const frameRef = useRef<HTMLIFrameElement>(null);
  // Held in a ref so an inline callback does not tear down the listener — and
  // with it every subscription — on each render.
  const onOutcomeRef = useRef(onOutcome);
  useEffect(() => {
    onOutcomeRef.current = onOutcome;
  }, [onOutcome]);
  // Subject to the store's unsubscribe, so a view that re-renders does not
  // accumulate a listener per render and get told about one change N times.
  const bridgeRef = useRef<FrameBridge | undefined>(undefined);
  const authority = useMemo(
    () => profile && bindHostProfile(store, profile),
    [store, profile],
  );
  const stylesheet = useCreateThemeVars();
  const hostUI = useHostUI({
    writeRoot: profile?.access.root ?? app,
    mayWriteUnder: async subject => {
      if (!authority) return isWithinApp(store, subject, app);
      await authorizeViewWrite(store, subject, app, authority);

      return true;
    },
    appTitle,
    frame: frameRef,
    table,
    app,
    account: actor?.subject,
  });
  const { handle: handleUI, forwardKey } = hostUI;
  const colorScheme = useFrameColorScheme();

  // Which plugin renders it. Resolved here rather than by each caller: a
  // table tab and an app page both need it, and two copies would drift.
  useEffect(() => {
    let cancelled = false;

    if (profile) return;

    (async () => {
      const schema = await readSchema(store, drive);
      // Read through the store rather than from a passed resource, so this
      // depends on a subject string instead of a proxy whose identity churns.
      const resource = await store.getResource(app);
      const value = await schemaValue(store, schema, resource, 'entrypoint');
      const found = typeof value === 'string' ? value : undefined;

      if (!cancelled) setEntrypoint(found ?? null);
    })().catch(e => {
      console.warn('Could not read the entry point of', app, e);
      if (!cancelled) setEntrypoint(null);
    });

    return () => {
      cancelled = true;
    };
  }, [store, drive, app, profile]);

  useEffect(() => {
    if (!entrypoint || profile) return;

    let cancelled = false;

    // No node holds an unhosted drive either, so its apps run from the
    // source this device has.
    if (store.noServer || store.isUnhostedDrive(drive)) {
      appSourceOf(store, drive, entrypoint)
        .then(source => {
          if (cancelled) return;

          if (source === undefined) {
            setProblem(
              /* @wc-ignore */ 'This app has no source, so there is nothing to run.',
            );

            return;
          }

          setSrcDoc(
            appFrameDocument({
              source,
              client: VIEW_CLIENT_SOURCE,
              nonce: newFrameNonce(),
            }),
          );
        })
        .catch((e: Error) => {
          if (!cancelled) setProblem(e.message);
        });

      return () => {
        cancelled = true;
      };
    }

    mintViewToken(store, drive, entrypoint)
      .then(result => {
        if (cancelled) return;

        if (!result.ok) {
          setProblem(result.error);

          return;
        }

        const query = new URLSearchParams({
          drive,
          plugin: entrypoint,
          token: result.token,
          format: 'html',
          // Ask for the shell that talks over a private port. A server that
          // predates it ignores this and serves the window shell.
          transport: 'port',
        });
        setSrc(`${store.getServerUrl()}/plugin-ui?${query.toString()}`);
      })
      .catch((e: Error) => {
        if (!cancelled) setProblem(e.message);
      });

    return () => {
      cancelled = true;
    };
  }, [store, drive, entrypoint, app, profile]);

  // A layout effect: the bridge has to listen before the frame's document can
  // say anything, because the first ready message decides how it is heard.
  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    // Per frame: `undo` reverts what this frame applied, nothing older.
    const controller = new AbortController();
    const selected = authority
      ? bindHostProfile(store, authority, controller.signal)
      : undefined;
    const changes = appChanges(store, drive, app, selected);
    const readSubscriptions = new Map<string, { active: boolean }>();

    const handle = (wire: unknown, originalSession: FrameSession) => {
      const canonical = isViewRequest(wire);
      const data = canonical
        ? { ...wire.args, __atomic: true, id: wire.id, op: wire.op }
        : wire;
      const session = canonical
        ? viewSession(originalSession, wire.id)
        : originalSession;
      const message = data as Record<string, unknown>;

      if (message.type === '__atomic_plugin_error') {
        if (selected?.access.signal?.aborted) return;
        const failure: AppError = {
          message: String(message.message ?? 'Something went wrong.'),
          stack: typeof message.stack === 'string' ? message.stack : undefined,
          phase: message.phase === 'load' ? 'load' : 'runtime',
        };
        setAppError(failure);
        onOutcomeRef.current?.({ ok: false, ...failure });

        return;
      }

      if (message.type === '__atomic_plugin_rendered') {
        if (selected?.access.signal?.aborted) return;
        onOutcomeRef.current?.({
          ok: true,
          children: typeof message.children === 'number' ? message.children : 0,
        });

        return;
      }

      // Before anything that reads, writes, draws host UI or forwards keys.
      if (withoutData) {
        if (isHostRequest(data))
          session.post(answerWithoutData(data, { app, table }));

        return;
      }

      if (forwardKey(message)) return;

      if (!isHostRequest(data)) return;

      try {
        assertHostProfile(selected);
      } catch (reason) {
        session.post({ id: data.id, error: String(reason?.message ?? reason) });

        return;
      }

      const prepareOpenResource = profile?.prepareOpenResource;

      const assertFrameCurrent = () => {
        assertHostProfile(selected);
        if (!session.isActive())
          throw new DOMException(
            /* @wc-ignore */ 'The app frame is no longer current.',
            'AbortError',
          );
      };

      if (data.op === 'openResource' && prepareOpenResource) {
        void (async () => {
          assertFrameCurrent();
          if (typeof data.subject !== 'string' || !data.subject)
            throw new Error('A resource subject is required');
          const subject = await prepareOpenResource(
            data.subject,
            assertFrameCurrent,
          );
          assertFrameCurrent();
          if (typeof subject !== 'string' || !subject)
            throw new Error('The prepared resource is unavailable');
          handleUI(
            { ...data, subject } as unknown as Parameters<typeof handleUI>[0],
            session.post,
          );
        })().catch(reason => {
          session.post({
            id: data.id,
            error: String(reason?.message ?? reason),
          });
        });

        return;
      }

      if (
        handleUI(
          data as unknown as Parameters<typeof handleUI>[0],
          session.post,
          session.isActive,
        )
      ) {
        return;
      }

      if (data.op === 'proxyConnect') {
        if (store.noServer) {
          session.post({ id: data.id, error: NO_SERVER_APP_MESSAGE });

          return;
        }

        if (!isPlatformId(data.platform)) {
          session.post({ id: data.id, error: 'platform is required' });

          return;
        }

        if (profile && !profile.connect) {
          session.post({
            id: data.id,
            error: 'This view cannot connect an account',
          });

          return;
        }

        // One question at a time; a second ask answers the first.
        const previous = connectAskRef.current;
        previous?.reply({ id: previous.id, result: { status: 'cancelled' } });
        const ask: ConnectAsk = {
          id: data.id,
          platform: data.platform!,
          reply: session.post,
          connectionId:
            profile && typeof data.connectionId === 'string'
              ? data.connectionId
              : undefined,
        };
        connectAskRef.current = ask;
        setConnectAsk(ask);

        // Offer a connection the person already has for this platform, so
        // using it for one more app needs no second trip through OAuth. A
        // proxy that cannot list them still lets them connect a new one.
        (profile
          ? Promise.resolve([])
          : existingConnections(store, data.platform!)
        )
          .catch((): ProxyConnection[] => [])
          .then(existing => {
            if (connectAskRef.current !== ask) return;
            const withExisting = { ...ask, existing };
            connectAskRef.current = withExisting;
            setConnectAsk(withExisting);
          });

        return;
      }

      if (data.op === 'subscribe' && typeof data.subject === 'string') {
        const subject = data.subject;
        const authorizeRead = selected?.authorizeRead;

        if (authorizeRead) {
          const token = readSubscriptions.get(subject) ?? { active: true };
          readSubscriptions.set(subject, token);
          void (async () => {
            assertHostProfile(selected);
            await authorizeRead(subject);
            assertHostProfile(selected);
            if (!token.active || !session.isActive()) return;
            session.watch(subject, () => {
              const remove = store.subscribe(subject, () => {
                void (async () => {
                  assertHostProfile(selected);
                  await authorizeRead(subject);
                  assertHostProfile(selected);
                  if (token.active) session.post({ __atomicChanged: subject });
                })().catch(() => {
                  if (token.active && readSubscriptions.get(subject) === token)
                    session.unwatch(subject);
                });
              });

              return () => {
                token.active = false;
                readSubscriptions.delete(subject);
                remove();
              };
            });
            session.post({ id: data.id, result: true });
          })().catch(reason => {
            if (
              !session.isActive() ||
              !token.active ||
              readSubscriptions.get(subject) !== token
            )
              return;
            token.active = false;
            readSubscriptions.delete(subject);
            session.unwatch(subject);
            session.post({
              id: data.id,
              error: String(reason?.message ?? reason),
            });
          });

          return;
        }

        session.watch(subject, () =>
          store.subscribe(subject, () => {
            try {
              assertHostProfile(selected);
              session.post({ __atomicChanged: subject });
            } catch {
              session.unwatch(subject);
            }
          }),
        );
        session.post({ id: data.id, result: true });

        return;
      }

      if (data.op === 'unsubscribe' && typeof data.subject === 'string') {
        const token = readSubscriptions.get(data.subject);
        if (token) token.active = false;
        readSubscriptions.delete(data.subject);
        session.unwatch(data.subject);
        session.post({ id: data.id, result: true });

        return;
      }

      const requestProfile =
        selected && data.op === 'context' && data.prepare === true
          ? {
              ...selected,
              access: { ...selected.access, assertCurrent: assertFrameCurrent },
            }
          : selected;
      void answer(
        store,
        app,
        drive,
        table,
        data,
        session.post,
        changes,
        requestProfile,
        profile?.proxy,
      );
    };

    // The `srcdoc` shell is this build's own, and always asks for a port.
    const bridge = new FrameBridge(
      frame,
      handle,
      '',
      window,
      undefined,
      srcDoc !== undefined,
    );
    bridgeRef.current = bridge;
    const stop = () => bridge.close();
    selected?.access.signal?.addEventListener('abort', stop, { once: true });

    return () => {
      selected?.access.signal?.removeEventListener('abort', stop);
      controller.abort();
      bridge.close();
      bridgeRef.current = undefined;
    };
  }, [
    store,
    app,
    drive,
    table,
    src,
    srcDoc,
    handleUI,
    forwardKey,
    withoutData,
    profile,
    authority,
  ]);

  useEffect(() => {
    bridgeRef.current?.setStyle(`${resetCss}\n${stylesheet}`, colorScheme);
  }, [stylesheet, colorScheme, src, srcDoc]);

  // The app never got as far as running: no token, no entry point, no source.
  // Reported as a failure like any other, so a caller waiting on an outcome
  // hears now rather than sitting out the timeout for a verdict of "unknown".
  useEffect(() => {
    if (problem !== undefined) {
      onOutcomeRef.current?.({ ok: false, phase: 'load', message: problem });
    } else if (entrypoint === null) {
      onOutcomeRef.current?.({
        ok: false,
        phase: 'load',
        message:
          /* @wc-ignore */ 'This app has no entry point, so there is nothing to run.',
      });
    }
  }, [problem, entrypoint]);

  if (problem !== undefined) {
    return <Problem>{problem}</Problem>;
  }

  if (entrypoint === null) {
    return (
      <Problem>
        This app has no entry point, so there is nothing to open.
      </Problem>
    );
  }

  if (src === undefined && srcDoc === undefined) {
    return <LoaderBlock />;
  }

  /** Answers `ask`, unless a newer ask took its place and answered it. */
  const finishAsk = (ask: ConnectAsk, used: ProxyConnection | undefined) => {
    if (connectAskRef.current?.id !== ask.id) return;
    ask.reply({
      id: ask.id,
      result: used
        ? {
            status: 'connected',
            connectionId: used.connection_id,
            platform: used.platform,
          }
        : { status: 'cancelled' },
    });
    connectAskRef.current = undefined;
    setConnectAsk(undefined);
  };

  const connect = async (ask: ConnectAsk) => {
    if (!store.getAgent()) throw new Error('Sign in to connect an account.');

    if (profile?.connect) {
      assertHostProfile(authority);
      const url = await profile.connect(ask.platform, ask.connectionId);
      assertHostProfile(authority);
      if (connectAskRef.current?.id === ask.id) location.assign(url);

      return;
    }

    const appAgent = await appAgentOf(store, { drive, app });
    const url = await proxyConnections(store).start(
      { drive, app, appAgent },
      ask.platform,
      location.href,
      await appLabel(store, app),
    );

    // Closing the dialog meanwhile was a no; leaving now would overrule it.
    if (connectAskRef.current?.id === ask.id) location.assign(url);
  };

  const shareExisting = async (connection: ProxyConnection) => {
    const appAgent = await appAgentOf(store, { drive, app });
    await proxyConnections(store).delegate(
      connection.connection_id,
      appAgent,
      await appLabel(store, app),
    );
  };

  const fixIt = () => {
    if (!appError) return;

    // Written as what the user would say, because it becomes the first
    // message of the chat and they have to be able to read it back.
    const prompt = /* @wc-ignore */ [
      'The app I have open just hit an error. Read its source with',
      'describe_app, work out what went wrong, and fix it with update_app.',
      '',
      `Error (${appError.phase === 'load' ? 'while opening the app' : 'while using it'}): ${appError.message}`,
      ...(appError.stack ? ['', 'Stack:', appError.stack] : []),
    ].join('\n');

    askAI({
      prompt,
      context: [
        newContextItem<AIAtomicResourceMessageContext>({
          type: 'atomic-resource',
          subject: app,
        }),
      ],
    });
  };

  return (
    <Wrapper>
      {appError && !silent && (
        <ErrorBar role='alert'>
          <ErrorText>
            <strong>This app hit an error.</strong> {appError.message}
          </ErrorText>
          <Row gap='0.5rem'>
            <Button onClick={fixIt}>Fix it</Button>
            <Button subtle onClick={() => setAppError(undefined)}>
              Dismiss
            </Button>
          </Row>
        </ErrorBar>
      )}
      {hostUI.element}
      {connectAsk && (
        <ConnectDialog
          app={appTitle}
          platform={platformName(connectAsk.platform)}
          proxySite={new URL(getIntegrationProxy()).host}
          existing={connectAsk.existing}
          onConnect={() => connect(connectAsk)}
          onUseExisting={shareExisting}
          onClosed={used => finishAsk(connectAsk, used)}
        />
      )}
      <Frame
        ref={frameRef}
        src={src}
        srcDoc={srcDoc}
        // `allow-modals` because confirm() and alert() are the first things
        // an app reaches for to guard a delete, and without it they return
        // false silently — the button does nothing and nothing says why. Still
        // no allow-same-origin, so the frame stays null-origin and cannot
        // touch this page.
        sandbox='allow-scripts allow-modals'
        // So an app can go full screen (`element.requestFullscreen()`); a
        // frame is not allowed to without it.
        allow='fullscreen'
        title='App'
      />
    </Wrapper>
  );
}

/** How a run of an app ended. */
export type AppOutcome =
  | { ok: true; children: number }
  | ({ ok: false } & AppError);

/** What the frame told us went wrong. */
export interface AppError {
  message: string;
  stack?: string;
  /** Whether the app failed to open at all, or broke while being used. */
  phase: 'load' | 'runtime';
}

/**
 * Serving one request, shaped so failures come back to the app as errors it
 * can render rather than as a promise nobody is watching.
 */
async function answer(
  store: ReturnType<typeof useStore>,
  app: string,
  drive: string,
  table: string | undefined,
  request: Parameters<typeof handleRequest>[3],
  post: (reply: HostReply) => void,
  changes: ViewChanges,
  profile?: HostStoreProfile,
  selectedProxy?: ProxyHost,
): Promise<void> {
  try {
    const result = await handleRequest(
      store,
      app,
      drive,
      request,
      table,
      profile ? selectedProxy : proxyHost(store, app, drive),
      changes,
      profile,
    );
    assertHostProfile(profile);
    post({
      id: request.id,
      result,
    });
  } catch (e) {
    post({
      id: request.id,
      error: (e as Error).message,
      ...(e instanceof HostError ? { code: e.code } : {}),
    });
  }
}

/** The configured proxy, managed with the signed-in user's key. */
function proxyConnections(store: ReturnType<typeof useStore>) {
  return new ProxyConnections(localStorage, getIntegrationProxy(), () =>
    store.getAgent(),
  );
}

/**
 * Each app's agent, looked up once per page. A failed lookup is forgotten so
 * the next request tries again (the app may get an identity meanwhile).
 */
const appAgents = new Map<string, Promise<string>>();

function cachedAppAgent(
  store: ReturnType<typeof useStore>,
  drive: string,
  app: string,
): Promise<string> {
  const key = JSON.stringify([store.getServerUrl(), drive, app]);
  let found = appAgents.get(key);

  if (!found) {
    found = appAgentOf(store, { drive, app });
    found.catch(() => appAgents.delete(key));
    appAgents.set(key, found);
  }

  return found;
}

/** This app's integration-proxy access, or none when signed out. */
function proxyHost(
  store: ReturnType<typeof useStore>,
  app: string,
  drive: string,
) {
  return store.getAgent() && !store.noServer
    ? proxyConnections(store).host(() => cachedAppAgent(store, drive, app))
    : undefined;
}

/** The person's own connections for `platform`, most recently used first. */
async function existingConnections(
  store: ReturnType<typeof useStore>,
  platform: string,
): Promise<ProxyConnection[]> {
  if (!store.getAgent()) return [];
  const rows = await proxyConnections(store).list(platform);

  return rows.sort((a, b) =>
    String(b.last_used_at ?? b.created_at ?? '').localeCompare(
      String(a.last_used_at ?? a.created_at ?? ''),
    ),
  );
}

/** What a delegation is labelled with at the proxy: the app's name. */
async function appLabel(
  store: ReturnType<typeof useStore>,
  app: string,
): Promise<string> {
  try {
    return (await store.getResource(app)).title || app;
  } catch {
    return app;
  }
}

/** Turns a platform slug into a display label when branding is unavailable. */
function platformName(id: string) {
  return id
    .split('-')
    .map(word => `${word[0]?.toUpperCase() ?? ''}${word.slice(1)}`)
    .join(' ');
}

interface ConnectAsk {
  id: number | string;
  platform: string;
  reply: (reply: HostReply) => void;
  /** Connections the person already has for this platform; unset while looking. */
  existing?: ProxyConnection[];
  connectionId?: string;
}

type MintResult = { ok: true; token: string } | { ok: false; error: string };

/**
 * Asking for the capability, shaped as a result rather than an exception: the
 * React Compiler cannot compile try/catch inside a component, and this is
 * called from one.
 */
async function mintViewToken(
  store: ReturnType<typeof useStore>,
  drive: string,
  plugin: string,
): Promise<MintResult> {
  const agent = store.getAgent();

  if (!agent) return { ok: false, error: 'Sign in to open this app.' };

  const url = `${store.getServerUrl()}/plugin-view-token`;

  try {
    const payload = JSON.stringify({ drive, plugin });
    const headers = await signRequest(
      url,
      agent,
      {},
      { method: 'POST', body: payload },
    );
    const response = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: payload,
    });

    if (!response.ok) {
      return {
        ok: false,
        error: errorMessageFromResponse(await response.text(), response.status),
      };
    }

    const body = (await response.json()) as { token: string };

    return { ok: true, token: body.token };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

const Frame = styled.iframe`
  border: none;
  width: 100%;
  /* An iframe never grows to fit its document: whatever height it is given is
   * the height the app gets, and anything taller is clipped. So take the whole
   * box the caller sized, and let the app scroll inside it. Both callers hand
   * it a sized box; the floor is only for the case where one forgets. */
  flex: 1;
  height: 100%;
  min-height: 20rem;
  background: ${p => p.theme.colors.bg};
`;

/** Keeps the frame filling whatever is left once the error bar has taken its height. */
const Wrapper = styled.div`
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
`;

/**
 * Sits above the app rather than replacing it: an app that threw in one button
 * is usually still readable, and throwing away what the user can see is a
 * worse trade than showing a bar over it.
 */
const ErrorBar = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  flex-wrap: wrap;
  padding: 0.5rem 0.75rem;
  border: 1px solid ${p => p.theme.colors.alert};
  border-radius: ${p => p.theme.radius};
  background-color: ${p => p.theme.colors.bg1};
  margin-bottom: 0.5rem;
`;

const ErrorText = styled.span`
  color: ${p => p.theme.colors.textLight};
  overflow-wrap: anywhere;
  min-width: 0;
`;

const Problem = styled.p`
  color: ${p => p.theme.colors.alert};
`;
