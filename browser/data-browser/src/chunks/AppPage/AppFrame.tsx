import { HostError, isViewRequest } from '@tomic/plugin';
import { viewSession } from '@helpers/extensions/viewSession';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { styled } from 'styled-components';
import {
  core,
  deviceReleaseSource,
  errorMessageFromResponse,
  server,
  signRequest,
  useCurrentAgent,
  useResource,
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
  postSigned,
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
} from '@helpers/proxyConnections';
import { NO_SERVER_APP_MESSAGE } from './noServer';
import appFrameUrl from 'virtual:app-frame-url';
import VIEW_CLIENT_SOURCE from './viewClient.js?raw';
import {
  appFrameDocument,
  appFrameSources,
  newFrameNonce,
} from './appFrameDocument';
import { appAgentOf, refuseInactive } from './appAgent';
import { subscribeAppKeyHandover } from './appKeyHandover';
import { ConnectDialog } from './ConnectDialog';
import { OpenAppGate } from './OpenAppGate';
import {
  BackgroundDialog,
  type BackgroundDeclaration,
} from './BackgroundDialog';
import { answerWithoutData } from './checkBridge';
import { useHostUI } from '@components/HostUI/hostUI';
import type { ViewChanges } from '@helpers/extensions/viewApply';
import {
  CollectionAppFrame,
  type CollectionAppFrameProps,
} from './CollectionAppFrame';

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
  // Another one starts the app again: with its new key, or its new source.
  const [revision, setRevision] = useState(0);
  useEffect(
    () =>
      subscribeAppKeyHandover(store, recovered => {
        if (recovered.app === props.app && recovered.drive === props.drive)
          setRevision(current => current + 1);
      }),
    [store, props.app, props.drive],
  );

  const session = (
    <AppFrameSession
      key={JSON.stringify([
        props.app,
        props.drive,
        props.table,
        props.view,
        props.resource,
        revision,
        actor?.subject,
      ])}
      {...props}
      onRefresh={() => setRevision(current => current + 1)}
    />
  );

  // The automatic check, which nobody is there to answer for.
  if (props.withoutData) return session;

  return (
    <OpenAppGate app={props.app} drive={props.drive}>
      {session}
    </OpenAppGate>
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
 *
 * A drive no server hosts has no server to mint a token either, but the page
 * itself comes from one, whose CSP leaves a `srcdoc` app blank. There the frame
 * is a file of this build (`appFrameFile`), which the page posts the source to.
 */
function AppFrameSession({
  app,
  drive,
  table,
  view,
  resource: pageOf,
  onOutcome,
  silent,
  withoutData,
  onRefresh,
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
   * The saved View of `table` this app is the tab of. An app can keep that
   * tab's own settings on it, so two tabs of the same app on one table can
   * show different things.
   */
  view?: string;
  /**
   * The resource this app is the page of, when its package's view is the
   * default view of that resource's class. `getData()` then answers
   * `{ resource }`.
   */
  resource?: string;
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
  /** Start over, which runs the source this device has by then. */
  onRefresh?: () => void;
}): React.JSX.Element {
  const store = useStore();
  const [actor] = useCurrentAgent();
  const [src, setSrc] = useState<string>();
  const [srcDoc, setSrcDoc] = useState<string>();
  // The app's code, when `src` is this build's own frame, which waits for it.
  const [ownSource, setOwnSource] = useState<string>();
  // This device got other code for the app than what is running.
  const [outdated, setOutdated] = useState(false);
  const [entrypoint, setEntrypoint] = useState<string | null>();
  const [problem, setProblem] = useState<string>();
  const [appError, setAppError] = useState<AppError>();
  // An app asking to connect a proxy platform. Drawn by this page, not the
  // frame, so only a click the person makes here can navigate away.
  const [connectAsk, setConnectAsk] = useState<ConnectAsk>();
  const connectAskRef = useRef<ConnectAsk | undefined>(undefined);
  // A plugin asking to work in the background: the consent is a click here.
  const [backgroundAsk, setBackgroundAsk] = useState<BackgroundAsk>();
  const backgroundAskRef = useRef<BackgroundAsk | undefined>(undefined);
  const [appTitle] = useTitle(useResource(app));
  const { askAI } = useAISidebar();
  const frameRef = useRef<HTMLIFrameElement>(null);
  /** Names this open view to the server, which lets one at a time work. */
  const [frameOwner] = useState(() => crypto.randomUUID());
  // Held in a ref so an inline callback does not tear down the listener — and
  // with it every subscription — on each render.
  const onOutcomeRef = useRef(onOutcome);
  useEffect(() => {
    onOutcomeRef.current = onOutcome;
  }, [onOutcome]);
  // Subject to the store's unsubscribe, so a view that re-renders does not
  // accumulate a listener per render and get told about one change N times.
  const bridgeRef = useRef<FrameBridge | undefined>(undefined);
  const stylesheet = useCreateThemeVars();
  const hostUI = useHostUI({
    writeRoot: app,
    mayWriteUnder: async subject => {
      await refuseInactive(store, { drive, app });

      return isWithinApp(store, subject, app, drive);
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

    (async () => {
      const schema = await readSchema(store, drive);
      // Read through the store rather than from a passed resource, so this
      // depends on a subject string instead of a proxy whose identity churns.
      const resource = await store.getResource(app);

      // A packaged plugin's Installation is its own entry point: its code is
      // the `ui.js` of the Release it pins, which every Installation of that
      // Release shares, instead of a source string copied into the drive.
      const classes = resource.get(core.properties.isA);

      if (
        Array.isArray(classes) &&
        classes.includes(server.classes.installation)
      ) {
        if (!cancelled) setEntrypoint(app);

        return;
      }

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
  }, [store, drive, app]);

  useEffect(() => {
    if (!entrypoint) return;

    let cancelled = false;
    let running: string | undefined;

    // A drive app's source is an ordinary property that this device already
    // has, so it runs from there: asking the server would download it again
    // on every visit. A packaged one's code comes from the server, except on
    // a drive that no server holds.
    if (entrypoint !== app || store.noServer || store.isUnhostedDrive(drive)) {
      // An Installation's code is on its Release, a drive app's on its script.
      (entrypoint === app
        ? deviceReleaseSource(store, app)
        : appSourceOf(store, drive, entrypoint)
      )
        .then(source => {
          if (cancelled) return;

          if (source === undefined) {
            setProblem(
              /* @wc-ignore */ 'This app has no source, so there is nothing to run.',
            );

            return;
          }

          running = source;

          if (!store.noServer) {
            setOwnSource(source);
            setSrc(appFrameUrl);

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

      // The copy here can be behind, or the app changed on another device
      // meanwhile. The person decides when to start over: the page cannot see
      // what they were typing in the frame.
      const unfollow =
        entrypoint === app
          ? undefined
          : store.subscribe(entrypoint, () => {
              appSourceOf(store, drive, entrypoint)
                .then(source => {
                  if (cancelled || running === undefined || !source) return;
                  setOutdated(source !== running);
                })
                .catch(() => undefined);
            });

      return () => {
        cancelled = true;
        unfollow?.();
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
  }, [store, drive, entrypoint, app]);

  // A layout effect: the bridge has to listen before the frame's document can
  // say anything, because the first ready message decides how it is heard.
  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    // Per frame: `undo` reverts what this frame applied, nothing older.
    const changes = appChanges(store, drive, app);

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

        // One question at a time; a second ask answers the first.
        const previous = connectAskRef.current;
        previous?.reply({ id: previous.id, result: { status: 'cancelled' } });
        const ask: ConnectAsk = {
          id: data.id,
          platform: data.platform!,
          reply: session.post,
        };
        connectAskRef.current = ask;
        setConnectAsk(ask);

        // Offer a connection the person already has for this platform, so
        // using it for one more app needs no second trip through OAuth. A
        // proxy that cannot list them still lets them connect a new one.
        existingConnections(store, data.platform!)
          .catch((): ProxyConnection[] => [])
          .then(existing => {
            if (connectAskRef.current !== ask) return;
            const withExisting = { ...ask, existing };
            connectAskRef.current = withExisting;
            setConnectAsk(withExisting);
          });

        return;
      }

      if (data.op === 'execution') {
        const target = data.subject ?? pageOf ?? table ?? app;
        const body = { drive, app, target };
        const post = (op: string, more: Record<string, unknown> = {}) =>
          postSigned<BackgroundState>(store, '/app-background', {
            ...body,
            op,
            ...more,
          });
        const fail = (e: unknown) =>
          session.post({ id: data.id, error: (e as Error).message });

        if (store.noServer || store.isUnhostedDrive(drive)) {
          session.post({ id: data.id, error: NO_SERVER_APP_MESSAGE });

          return;
        }

        if (data.action !== 'enable') {
          const known = [
            'state',
            'disable',
            'start',
            'cancel',
            'claim',
            'release',
          ];

          if (!known.includes(String(data.action))) {
            session.post({ id: data.id, error: 'Unknown execution action' });

            return;
          }

          post(String(data.action), {
            ...(data.action === 'start' && data.args !== undefined
              ? { request: data.args }
              : {}),
            ...(data.action === 'claim' && typeof data.ttlMs === 'number'
              ? { ttlMs: data.ttlMs }
              : {}),
            ...(data.action === 'claim' || data.action === 'release'
              ? { owner: frameOwner }
              : {}),
          })
            .then(result => session.post({ id: data.id, result }))
            .catch(fail);

          return;
        }

        // Turning it on: ask the person here, with what the package declares.
        post('state')
          .then(async state => {
            if (!state.declared)
              throw new Error('This plugin declares no background work.');
            // One question at a time; a second ask answers the first.
            const previous = backgroundAskRef.current;
            previous?.reply({ id: previous.id, result: previous.state });
            const ask: BackgroundAsk = {
              id: data.id,
              target,
              targetTitle: (await store.getResource(target)).title,
              declared: state.declared,
              state,
              platform:
                isPlatformId(data.platform) && state.declared.proxy
                  ? data.platform
                  : undefined,
              connectionId: data.connectionId,
              reply: session.post,
            };
            backgroundAskRef.current = ask;
            setBackgroundAsk(ask);
          })
          .catch(fail);

        return;
      }

      if (data.op === 'subscribe' && typeof data.subject === 'string') {
        const subject = data.subject;
        session.watch(subject, () =>
          store.subscribe(subject, () =>
            session.post({ __atomicChanged: subject }),
          ),
        );
        session.post({ id: data.id, result: true });

        return;
      }

      if (data.op === 'unsubscribe' && typeof data.subject === 'string') {
        session.unwatch(data.subject);
        session.post({ id: data.id, result: true });

        return;
      }

      void answer(
        store,
        app,
        drive,
        table,
        data,
        session.post,
        changes,
        view,
        pageOf,
      );
    };

    // Both of these shells are this build's own, and always ask for a port.
    const bridge = new FrameBridge(
      frame,
      handle,
      '',
      window,
      () => {
        if (ownSource === undefined) return;
        frame.contentWindow?.postMessage(
          appFrameSources({ source: ownSource, client: VIEW_CLIENT_SOURCE }),
          '*',
        );
      },
      srcDoc !== undefined || ownSource !== undefined,
    );
    bridgeRef.current = bridge;

    return () => {
      bridge.close();
      bridgeRef.current = undefined;
    };
  }, [
    store,
    app,
    drive,
    table,
    view,
    pageOf,
    src,
    srcDoc,
    ownSource,
    handleUI,
    forwardKey,
    withoutData,
    frameOwner,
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

  const allowBackground = async (ask: BackgroundAsk, writes: boolean) => {
    const appAgent = await appAgentOf(store, { drive, app });
    const connections = proxyConnections(store);
    const proxy = ask.platform
      ? {
          origin: connections.origin,
          connections: [
            await connections.standingGrant({
              appAgent,
              platform: ask.platform,
              connectionId: ask.connectionId,
            }),
          ],
          writes,
        }
      : undefined;
    ask.state = await postSigned<BackgroundState>(store, '/app-background', {
      drive,
      app,
      target: ask.target,
      op: 'enable',
      ...(proxy ? { proxy } : {}),
    });
  };

  const finishBackgroundAsk = (ask: BackgroundAsk) => {
    if (backgroundAskRef.current?.id !== ask.id) return;
    ask.reply({ id: ask.id, result: ask.state });
    backgroundAskRef.current = undefined;
    setBackgroundAsk(undefined);
  };

  const connect = async (ask: ConnectAsk) => {
    if (!store.getAgent()) throw new Error('Sign in to connect an account.');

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
      'The app I have open just hit an error. Read its source,',
      'work out what went wrong, and fix it with update_app.',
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
          <BarText>
            <strong>This app hit an error.</strong> {appError.message}
          </BarText>
          <Row gap='0.5rem'>
            <Button onClick={fixIt}>Fix it</Button>
            <Button subtle onClick={() => setAppError(undefined)}>
              Dismiss
            </Button>
          </Row>
        </ErrorBar>
      )}
      {outdated && !silent && (
        <Bar role='status'>
          <BarText>
            This app was updated. Refresh to use the new version.
          </BarText>
          <Button onClick={onRefresh}>Refresh</Button>
        </Bar>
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
      {backgroundAsk && (
        <BackgroundDialog
          app={appTitle}
          target={backgroundAsk.targetTitle}
          declared={backgroundAsk.declared}
          platform={
            backgroundAsk.platform && platformName(backgroundAsk.platform)
          }
          proxySite={new URL(getIntegrationProxy()).host}
          onAllow={writes => allowBackground(backgroundAsk, writes)}
          onClosed={() => finishBackgroundAsk(backgroundAsk)}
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
        // frame is not allowed to without it. `allow` alone: Chrome warns
        // that it overrides a legacy `allowfullscreen` next to it.
        allow='fullscreen'
        title='App'
      />
    </Wrapper>
  );
}

/** What `/app-background` answers: the state of one resource's background work. */
interface BackgroundState {
  declared?: BackgroundDeclaration;
  enabled: boolean;
  [key: string]: unknown;
}

/** A frame's `execution('enable')`, waiting for the person. */
interface BackgroundAsk {
  id: number | string;
  target: string;
  targetTitle: string;
  declared: BackgroundDeclaration;
  /** What the frame is answered with: the state before, or after turning on. */
  state: BackgroundState;
  platform?: string;
  connectionId?: string;
  reply: (reply: HostReply) => void;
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
  view?: string,
  resource?: string,
): Promise<void> {
  try {
    post({
      id: request.id,
      result: await handleRequest(
        store,
        app,
        drive,
        request,
        table,
        proxyHost(store, app, drive),
        changes,
        view,
        resource,
      ),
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

/** `pets` -> `Pets`, `github-issues` -> `Github Issues`. */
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

/** Keeps the frame filling whatever is left once a bar has taken its height. */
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
const Bar = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  flex-wrap: wrap;
  padding: 0.5rem 0.75rem;
  border: 1px solid ${p => p.theme.colors.bg2};
  border-radius: ${p => p.theme.radius};
  background-color: ${p => p.theme.colors.bg1};
  margin-bottom: 0.5rem;
`;

const ErrorBar = styled(Bar)`
  border-color: ${p => p.theme.colors.alert};
`;

const BarText = styled.span`
  color: ${p => p.theme.colors.textLight};
  overflow-wrap: anywhere;
  min-width: 0;
`;

const Problem = styled.p`
  color: ${p => p.theme.colors.alert};
`;
