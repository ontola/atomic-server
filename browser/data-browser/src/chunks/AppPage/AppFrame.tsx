import { HostError, isViewRequest } from '@tomic/plugin';
import { appSourceOf } from '@tomic/lib';
import { viewSession } from '@helpers/extensions/viewSession';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { styled } from 'styled-components';
import {
  useCurrentAgent,
  useResource,
  useStore,
  useTitle,
  type NativeLookup,
} from '@tomic/react';
import {
  FrameBridge,
  type FrameSession,
} from '@helpers/extensions/FrameBridge';
import {
  appChanges,
  appReads,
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
import { PillButton, Subtitle } from '@views/getting-started/chrome';
import { ResourceNotice } from '@views/ResourceNotice';
import { driveHasServer } from '@helpers/driveData';
import { isRunningInTauri } from '@helpers/tauri';
import { getIntegrationProxy } from '@helpers/integrationProxy';
import {
  isPlatformId,
  ProxyConnections,
  type ProxyConnection,
} from '@helpers/proxyConnections';
import { NO_SERVER_APP_MESSAGE } from './noServer';
import VIEW_CLIENT_SOURCE from './viewClient.js?raw';
import { APP_LOOK } from './appLook';
import { appFrameSources } from './appFrameDocument';
import { loadAppCode, type AppCode, type NoAppCode } from './appCode';
import { hashAppCode, onCheckedApp } from './openedApps';
import { appAgentOf, refuseInactive } from './appAgent';
import { subscribeAppKeyHandover } from './appKeyHandover';
import { subscribeWithin } from './subscribeWithin';
import { ConnectDialog } from './ConnectDialog';
import type { TableQuestions } from './tableQuestions';
import { OpenAppGate } from './OpenAppGate';
import { AppBuilding } from './AppBuilding';
import { useAppBuilding } from './useAppBuilding';
import {
  BackgroundDialog,
  type BackgroundDeclaration,
} from './BackgroundDialog';
import { checkClient, type FrameCheck } from './appCheck';
import { appErrorReporter } from './appErrorReporter';
import { useAppAccess } from './useAppAccess';
import { addressesSaved, idsLookedUp } from './otherServers';
import { isReadableById, type AppPlace, type ReadConsent } from './appReads';
import { useHostUI } from '@components/HostUI/hostUI';
import type { ViewChanges } from '@helpers/extensions/viewApply';
import {
  CollectionAppFrame,
  type CollectionAppFrameProps,
} from './CollectionAppFrame';

interface AppFrameProps {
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
   * Run the app for this check instead of for a person. Its frame then talks
   * to the check alone: nothing it asks reaches the store or the host's UI,
   * as nobody has read its code yet.
   */
  check?: FrameCheck;
}

/** Changing installation or destination must discard source tokens and pending replies. */
export function AppFrame(props: AppFrameProps | CollectionAppFrameProps) {
  if ('bundle' in props) return <CollectionAppFrame {...props} />;

  // The check runs an app to find out whether it is finished.
  return props.check ? (
    <InstalledAppFrame {...props} />
  ) : (
    <FinishedAppFrame {...props} />
  );
}

/** The app, or a screen that says it is still being built. */
function FinishedAppFrame(props: AppFrameProps) {
  const { app, drive } = props;
  const state = useAppBuilding(app, drive);
  const [openedAnyway, setOpenedAnyway] = useState<string>();

  if (state === 'unknown') return <LoaderBlock />;

  if (state === 'ready' || openedAnyway === app)
    return <InstalledAppFrame {...props} />;

  return (
    <AppBuilding
      app={app}
      drive={drive}
      stopped={state === 'stopped'}
      onOpenAnyway={() => setOpenedAnyway(app)}
    />
  );
}

function InstalledAppFrame(props: AppFrameProps) {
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

  return (
    <LoadedAppFrame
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
}

interface RefreshProps {
  /** Start over with the code this device has by then, through the gate again. */
  onRefresh: () => void;
}

/** Finds the app's code, then runs exactly that once the gate lets it. */
function LoadedAppFrame(props: AppFrameProps & RefreshProps) {
  const { app, drive, check } = props;
  const store = useStore();
  const [actor] = useCurrentAgent();
  const [code, setCode] = useState<AppCode | NoAppCode>();
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;

    void loadAppCode(store, app, drive, check && checkClient(check)).then(
      found => {
        if (!cancelled) setCode(found);
      },
    );

    return () => {
      cancelled = true;
    };
  }, [store, app, drive, check, attempt]);

  // The app never got as far as running: no token, no entry point, no source.
  // Reported as a failure like any other, so a caller waiting on an outcome
  // hears now rather than sitting out the timeout for a verdict of "unknown".
  useEffect(() => {
    if (code && 'problem' in code) {
      check?.failed(
        code.problem ??
          (code.missing
            ? /* @wc-ignore */ `Part of this app is not on this device (${code.missing}), so there is nothing to run.`
            : /* @wc-ignore */ 'This app has no entry point, so there is nothing to run.'),
      );
    }
  }, [check, code]);

  if (!code) return <LoaderBlock />;

  const reload = () => {
    setCode(undefined);
    setAttempt(attempt + 1);
  };

  if ('problem' in code) {
    if (code.missing)
      return <IncompleteApp app={app} why={code.missing} onRetry={reload} />;

    return (
      <Problem>
        {code.problem ?? (
          <>This app has no entry point, so there is nothing to open.</>
        )}
      </Problem>
    );
  }

  const session = <AppFrameSession {...props} code={code} />;

  // The automatic check, which nobody is there to answer for.
  if (check) return session;

  return (
    <OpenAppGate
      // Other code is another question.
      key={`${code.hash} ${code.src}`}
      app={app}
      drive={drive}
      place={props.table ?? props.resource}
      account={actor?.subject ?? ''}
      code={code}
      onExpired={reload}
    >
      {session}
    </OpenAppGate>
  );
}

/** For an app this device holds only part of, which its server did not bring. */
function IncompleteApp({
  app,
  why,
  onRetry,
}: {
  app: string;
  why: NativeLookup;
  onRetry: () => void;
}): React.JSX.Element {
  const explanation = (() => {
    if (why === 'unreachable') {
      return 'Part of this app is not stored on this device, and its server could not be reached. Try again once you are connected.';
    }

    if (why === 'noServer') {
      return 'Part of this app is not stored on this device, and its drive has no server to ask. Another device still has to sync it.';
    }

    if (why === 'refused') {
      return 'Part of this app is not stored on this device, and this account cannot read it. Ask its owner to share it with you.';
    }

    return 'Part of this app is not stored on this device, and could not be found. It may have been deleted.';
  })();

  return (
    <ResourceNotice
      title="This app isn't complete on this device yet"
      subject={app}
      actions={<PillButton onClick={onRetry}>Retry</PillButton>}
    >
      <Subtitle>{explanation}</Subtitle>
    </ResourceNotice>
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
 * So it is when the server is another origin than the page, as in the desktop
 * app: the page gets the source from it, and shows no frame of another origin.
 */
function AppFrameSession({
  app,
  drive,
  table,
  view,
  resource: pageOf,
  check,
  code: { hash, script, src, srcDoc, source: ownSource },
  onRefresh,
}: AppFrameProps & RefreshProps & { code: AppCode }): React.JSX.Element {
  const store = useStore();
  const [actor] = useCurrentAgent();
  // This device got other code for the app than what is running.
  const [outdated, setOutdated] = useState(false);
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
  // Subject to the store's unsubscribe, so a view that re-renders does not
  // accumulate a listener per render and get told about one change N times.
  const bridgeRef = useRef<FrameBridge | undefined>(undefined);
  /** Set while the frame is asked whether somebody is typing in it. */
  const startOverRef = useRef<(() => void) | undefined>(undefined);
  const stylesheet = useCreateThemeVars();
  // What it asks for outside its own data.
  const {
    consent,
    questions,
    allow,
    dialog: accessDialog,
  } = useAppAccess({ app, drive, table, pageOf }, appTitle);
  const hostUI = useHostUI({
    writeRoot: app,
    onPicked: allow,
    requireRead: subject =>
      appReads(store, { app, drive, table, pageOf }, consent).read(subject),
    contacts: appReads(store, { app, drive, table, pageOf }, consent),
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

  // The copy here can be behind, or the app changed on another device
  // meanwhile. The person decides when to start over: the page cannot see
  // what they were typing in the frame.
  useEffect(() => {
    if (!script) return;

    let cancelled = false;

    const compare = () => {
      appSourceOf(store, drive, script)
        .then(source => {
          if (!cancelled && source) setOutdated(hashAppCode(source) !== hash);
        })
        .catch(() => undefined);
    };

    // It may also have changed while the question stood.
    compare();
    const unfollow = store.subscribe(script, compare);

    // Only the open drive is kept in sync, so ask for this one itself.
    const elsewhere =
      !store.noServer &&
      !store.isUnhostedDrive(drive) &&
      store.normalizeSubject(drive) !==
        store.normalizeSubject(store.getDrive() ?? '');
    const letGo = elsewhere ? store.subscribeLive(script) : undefined;
    if (elsewhere)
      void store.fetchResourceFromServer(script).catch(() => undefined);

    return () => {
      cancelled = true;
      unfollow();
      letGo?.();
    };
  }, [store, drive, script, hash]);

  // The assistant changed it for the person, who should not have to ask for
  // that. Unless they are typing in it, which only the frame knows.
  useEffect(() => {
    if (!script || check) return;

    return onCheckedApp(app, () => {
      appSourceOf(store, drive, script)
        .then(source => {
          if (!source || hashAppCode(source) === hash) return;
          startOverRef.current = onRefresh;
          bridgeRef.current?.post({ type: 'atomic.view.typing', version: 1 });
        })
        .catch(() => undefined);
    });
  }, [store, app, drive, script, hash, check, onRefresh]);

  // A layout effect: the bridge has to listen before the frame's document can
  // say anything, because the first ready message decides how it is heard.
  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    // Per frame: `undo` reverts what this frame applied, nothing older.
    const changes = appChanges(store, drive, app, questions);
    // What goes wrong from here on, for the app's author. A check is not
    // somebody using the app, and without a server there is nobody to tell.
    const errors =
      check || store.noServer || !driveHasServer(store, drive)
        ? undefined
        : appErrorReporter(async batch => {
            // The app reads what this person may read, and an error can hold
            // it. So only who may write the app tells its author; the server
            // refuses anyone else too.
            const resource = await store.getResource(app);
            const [mayWrite] = await resource.canWrite(
              store.getAgent()?.subject,
            );
            if (!mayWrite) throw new Error('Only who may edit the app reports');

            return postSigned(store, '/app-errors', {
              drive,
              app,
              source: hash,
              errors: batch,
            });
          });

    const handle = (wire: unknown, originalSession: FrameSession) => {
      const canonical = isViewRequest(wire);
      const data = canonical
        ? { ...wire.args, __atomic: true, id: wire.id, op: wire.op }
        : wire;
      const session = canonical
        ? viewSession(originalSession, wire.id)
        : originalSession;
      const message = data as Record<string, unknown>;

      // Before anything that reads, writes, draws host UI or forwards keys.
      if (check) {
        check.handle(message, session);

        return;
      }

      if (message.type === '__atomic_plugin_error') {
        const failure: AppError = {
          message: String(message.message ?? 'Something went wrong.'),
          stack: typeof message.stack === 'string' ? message.stack : undefined,
          phase: message.phase === 'load' ? 'load' : 'runtime',
        };
        errors?.report(failure);
        setAppError(failure);

        return;
      }

      if (message.type === '__atomic_plugin_console') {
        errors?.report({ phase: 'console', message: String(message.message) });

        return;
      }

      if (message.type === 'atomic.view.typing') {
        const startOver = startOverRef.current;
        startOverRef.current = undefined;
        if (message.typing === false) startOver?.();

        return;
      }

      if (forwardKey(message)) return;

      if (!isHostRequest(data)) return;

      const place: AppPlace = { app, drive, table, pageOf };
      // The frame gives up on a request after a while, but not on a person.
      const waiting = () =>
        originalSession.post({
          type: 'atomic.view.waiting',
          version: 1,
          id: data.id,
        });
      const asking: ReadConsent = {
        ...consent,
        ask: root => {
          waiting();

          return consent.ask(root);
        },
        askContact: origin => {
          waiting();

          return consent.askContact(origin);
        },
      };

      const serve = () => {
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

          // A change says that something is there, so the app must be allowed to
          // read it, and still be when the change comes.
          const changed = async () => {
            const resource = await store.getResource(subject);
            if (
              isReadableById(resource) ||
              (await appReads(store, place, consent).allows(subject))
            )
              session.post({ __atomicChanged: subject });
            else session.unwatch(subject);
          };

          appReads(store, place, asking)
            .read(subject)
            .then(
              () => {
                session.watch(subject, () =>
                  subscribeWithin(
                    store,
                    subject,
                    () => void changed().catch(() => {}),
                  ),
                );
                session.post({ id: data.id, result: true });
              },
              (e: Error) => session.post(failure(data.id, e)),
            );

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
          asking,
          questions,
          view,
          pageOf,
        );
      };

      // The host's own UI loads what the app names too, so nothing of a request
      // is served before the person allowed the servers it is on.
      const contacts = [...idsLookedUp(data), ...addressesSaved(data)];

      if (contacts.length === 0) serve();
      else
        appReads(store, place, asking)
          .reachFor(data)
          .then(serve)
          .catch((e: Error) => session.post(failure(data.id, e)));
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
          appFrameSources({
            source: ownSource,
            client: check ? checkClient(check) : VIEW_CLIENT_SOURCE,
          }),
          '*',
        );
      },
      srcDoc !== undefined || ownSource !== undefined,
    );
    bridgeRef.current = bridge;

    return () => {
      bridge.close();
      errors?.flush();
      bridgeRef.current = undefined;
    };
  }, [
    hash,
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
    check,
    frameOwner,
    consent,
    questions,
  ]);

  useEffect(() => {
    bridgeRef.current?.setStyle(
      `${resetCss}\n${stylesheet}\n${APP_LOOK}`,
      colorScheme,
    );
  }, [stylesheet, colorScheme, src, srcDoc]);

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
      // What the person read in the dialog.
      importHosts: ask.declared.importHosts ?? [],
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
      {appError && (
        <ErrorBar role='alert'>
          <BarText>
            <strong>This app hit an error.</strong>{' '}
            {appError.phase === 'load'
              ? 'It could not open.'
              : 'What you just did may not have worked.'}
            <details>
              <summary>Details</summary>
              <pre>{appError.message}</pre>
            </details>
          </BarText>
          <Row gap='0.5rem'>
            <Button onClick={fixIt}>Fix it</Button>
            <Button subtle onClick={() => setAppError(undefined)}>
              Dismiss
            </Button>
          </Row>
        </ErrorBar>
      )}
      {outdated && !check && (
        <Bar role='status'>
          <BarText>
            This app was updated. Refresh to use the new version.
          </BarText>
          <Button onClick={onRefresh}>Refresh</Button>
        </Bar>
      )}
      {hostUI.element}
      {accessDialog}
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
        // A check has no person to ask, so there it stays away.
        sandbox={check ? 'allow-scripts' : 'allow-scripts allow-modals'}
        // So an app can go full screen (`element.requestFullscreen()`); a
        // frame is not allowed to without it. `allow` alone: Chrome warns
        // that it overrides a legacy `allowfullscreen` next to it. Not in the
        // desktop app: nothing there says that an app fills the screen, so it
        // could pass for Atomic itself and ask for a secret.
        allow={check || isRunningInTauri() ? undefined : 'fullscreen'}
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

/** What the frame told us went wrong. */
interface AppError {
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
  consent: ReadConsent,
  questions: TableQuestions,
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
        consent,
        questions,
      ),
    });
  } catch (e) {
    post(failure(request.id, e as Error));
  }
}

const failure = (id: number | string, e: Error): HostReply => ({
  id,
  error: e.message,
  ...(e instanceof HostError ? { code: e.code } : {}),
});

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

const BarText = styled.div`
  color: ${p => p.theme.colors.textLight};
  overflow-wrap: anywhere;
  min-width: 0;
  flex: 1 1 20rem;

  pre {
    margin: 0;
    max-height: 10rem;
    overflow-y: auto;
    white-space: pre-wrap;
  }
`;

const Problem = styled.p`
  color: ${p => p.theme.colors.alert};
`;
