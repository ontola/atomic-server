import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import toast from 'react-hot-toast';
import { HostError, isViewActiveEvent, isViewKeyEvent } from '@tomic/plugin';
import {
  ConfirmationDialog,
  ConfirmationDialogTheme,
} from '@tomic/resource-ui/components/ConfirmationDialog';
import {
  DropdownMenu,
  type DropdownItem,
} from '@tomic/resource-ui/components/Dropdown/index';
import { AutoOpenTrigger } from '@tomic/ui/components/Dropdown/AutoOpenTrigger';
import { useResourceContextMenu } from '@tomic/resource-ui/components/ResourceContextMenu/ResourceContextMenuContext';
import { OpenShareDialog } from '@components/Share/ShareDialog';
import { useLocale } from '@components/LocaleContext';
import { useNavigateWithTransition } from '@hooks/useNavigateWithTransition';
import { constructOpenURL } from '../../helpers/navigation';
import { externalLink, openInNewTab } from '@helpers/extensions/externalLink';
import { appLaunchInfo, appNoteRoute } from './appLaunchInfo';
import { appPreferences } from './appPreferences';
import { PRESENCE_ACTIVITY_EVENT, useStore } from '@tomic/react';
import type { Contacts } from './formContacts';
import { formPlace, type FormPlace } from './formPlace';
import { FilePickerDialog } from '@tomic/resource-ui/components/forms/FilePicker/FilePickerDialog';
import {
  MayLoadFileContext,
  type MayLoadFile,
} from '@tomic/resource-ui/views/File/MayLoadFileContext';
import type { HostReply } from '@chunks/AppPage/hostStore';
import {
  AppFormDialog,
  AppDestinationDialog,
  AskedBy,
  PickResourceDialog,
} from './hostUIDialogs';
import { fetchPublicDocument } from './publicDocument';
import { parseAppDownload, saveAppDownload } from './appDownload';
import {
  parseConfirm,
  parseForm,
  parseMenu,
  parsePickFile,
  parsePickResource,
  parsePoint,
  parseSubject,
  parseToast,
  placeInFrame,
  shouldForwardKey,
  type ConfirmAsk,
  type FormAsk,
  type MenuEntry,
  type PickResourceAsk,
  type Point,
} from './hostUIRequests';

/**
 * The host UI an app's view can ask for: a confirm, a toast, a menu at a
 * point, the resource menu, the share dialog, opening a resource, the
 * resource and file pickers, and a form for a resource.
 *
 * Drawn here rather than in the frame for two reasons. A frame cannot draw
 * outside its own box, so its menus would be cut off at the edge. And these
 * should be the host's own components, so an app looks like part of Atomic
 * instead of every app rebuilding them. Each one names the app that asked,
 * so an app cannot pass a prompt off as the host's.
 *
 * One question at a time per frame: a new ask answers the open one as
 * cancelled, the same rule `proxyConnect` follows.
 */
export function forwardViewKey(
  frame: HTMLIFrameElement | null,
  message: unknown,
): boolean {
  if (isViewActiveEvent(message)) {
    window.dispatchEvent(new Event(PRESENCE_ACTIVITY_EVENT));

    return true;
  }

  if (!isViewKeyEvent(message)) return false;

  if (shouldForwardKey(message)) {
    frame?.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: message.key,
        code: message.code,
        ctrlKey: message.ctrlKey,
        metaKey: message.metaKey,
        shiftKey: message.shiftKey,
        altKey: message.altKey,
        bubbles: true,
        cancelable: true,
      }),
    );
  }

  return true;
}

export function useHostUI({
  writeRoot,
  mayWriteUnder,
  requireRead,
  contacts,
  onPicked,
  appTitle,
  frame,
  table,
  app,
  account,
}: {
  /** Where uploads go, and a form's parent by default: the app, or the page. */
  writeRoot: string;
  /** Whether this view may write under `subject`, by its own write policy. */
  mayWriteUnder: (subject: string) => Promise<boolean>;
  /** Rejects when this view may not read `subject`, after asking the person. */
  requireRead: (subject: string) => Promise<unknown>;
  /** Set when the person is asked before another server is contacted. */
  contacts?: Contacts;
  /** The person chose this resource for the view. */
  onPicked?: (subject: string) => void;
  /** The app or plugin's name, shown on everything it asks for. */
  appTitle: string;
  frame: React.RefObject<HTMLIFrameElement | null>;
  /** Set when the app is a view of a table, so it knows where it sits. */
  table?: string;
  /** Stable installation and account for drive-app launch and local state. */
  app?: string;
  account?: string;
}): {
  /** Answers `request` if it is a UI ask; false when it is not one. */
  handle: (
    request: UIRequest,
    post: (reply: HostReply) => void,
    isActive?: () => boolean,
  ) => boolean;
  /** Passes a key the frame did not handle to the host's shortcuts, and that
   *  somebody is using the frame. */
  forwardKey: (message: unknown) => boolean;
  element: JSX.Element;
} {
  const [ask, setAsk] = useState<UIAsk>();
  const askRef = useRef<UIAsk | undefined>(undefined);
  const frameGeneration = useRef(0);
  const navigate = useNavigateWithTransition();
  const { openResourceMenu } = useResourceContextMenu();
  const { locale } = useLocale();
  const store = useStore();

  // Read through a ref: `handle` is captured once by the frame bridge, and
  // must still see the current title, locale and navigation.
  const latest = useRef({
    navigate,
    openResourceMenu,
    locale,
    appTitle,
    table,
    writeRoot,
    mayWriteUnder,
    requireRead,
    contacts,
    app,
    account,
  });
  useEffect(() => {
    latest.current = {
      navigate,
      openResourceMenu,
      locale,
      appTitle,
      table,
      writeRoot,
      mayWriteUnder,
      requireRead,
      contacts,
      app,
      account,
    };
  });

  const open = useCallback((next: UIAsk) => {
    const previous = askRef.current;
    previous?.reply({ id: previous.id, result: cancelledResult(previous) });
    askRef.current = next;
    setAsk(next);
  }, []);

  const finish = useCallback((done: UIAsk, result: unknown) => {
    if (askRef.current !== done) return;
    done.reply({ id: done.id, result });
    askRef.current = undefined;
    setAsk(undefined);
  }, []);

  // These new consent operations fail closed on any later frame load, even
  // when its replacement document never sends the bridge's ready message.
  useEffect(() =>
    subscribeFrameLoad(frame, () => {
      frameGeneration.current++;
      const pending = askRef.current;

      if (
        pending?.kind === 'fetchPublicDocument' ||
        pending?.kind === 'download'
      ) {
        finish(pending, cancelledResult(pending));
      }
    }),
  );

  const handle = useCallback(
    (
      request: UIRequest,
      post: (reply: HostReply) => void,
      isActive: () => boolean = () => true,
    ): boolean => {
      if (!UI_OPS.has(request.op)) return false;

      const now = latest.current;
      const generation = frameGeneration.current;
      const isCurrent = () =>
        isActive() && generation === frameGeneration.current;
      const reply = (result: unknown) => post({ id: request.id, result });

      try {
        switch (request.op) {
          case 'confirm':
            open({
              kind: 'confirm',
              id: request.id,
              reply: post,
              confirm: parseConfirm(request),
            });
            break;

          case 'toast': {
            const { text, kind } = parseToast(request);
            const message = `${now.appTitle}: ${text}`;

            if (kind === 'success') toast.success(message);
            else if (kind === 'error') toast.error(message);
            else toast(message);

            reply(true);
            break;
          }

          case 'menu': {
            const menu = parseMenu(request);
            open({
              kind: 'menu',
              id: request.id,
              reply: post,
              at: placeInFrame(menu.at, frameRect(frame)),
              items: menu.items,
            });
            break;
          }

          case 'resourceMenu': {
            const subject = parseSubject(request);
            const at = placeInFrame(parsePoint(request.at), frameRect(frame));
            now.openResourceMenu(subject, pointerAt(at));
            reply(true);
            break;
          }

          case 'share':
            open({
              kind: 'share',
              id: request.id,
              reply: post,
              subject: parseSubject(request),
            });
            break;

          case 'openExternal':
            open({
              kind: 'openExternal',
              id: request.id,
              reply: post,
              url: externalLink(request.url),
            });
            break;

          case 'fetchPublicDocument':
            open({
              kind: 'fetchPublicDocument',
              isActive: isCurrent,
              id: request.id,
              reply: post,
              url: externalLink(request.url),
            });
            break;

          case 'download':
            open({
              kind: 'download',
              isActive: isCurrent,
              id: request.id,
              reply: post,
              ...parseAppDownload({ blob: request.blob, name: request.name }),
            });
            break;

          case 'getAppLaunchInfo':
            if (now.app) {
              reply(appLaunchInfo(now.app, new URL(window.location.href)));
            } else {
              post({ id: request.id, error: 'No installed app context' });
            }

            break;

          case 'replaceAppRoute': {
            if (!now.app) {
              post({ id: request.id, error: 'No installed app context' });

              break;
            }

            const location = new URL(window.location.href);
            const route = appNoteRoute(now.app, location, request.note);

            if (route.href !== location.href) {
              window.history.replaceState(window.history.state, '', route.href);
            }

            reply(null);

            break;
          }

          case 'getPreferences':

          case 'setPreference': {
            if (!now.app || !now.account) {
              post({
                id: request.id,
                error: 'No installed app and account context',
              });
              break;
            }

            const preferences = appPreferences(
              window.localStorage,
              now.app,
              now.account,
            );

            if (request.op === 'getPreferences') reply(preferences.all());
            else {
              preferences.set(request.key, request.value);
              reply(null);
            }

            break;
          }

          case 'openResource':
            now.navigate(constructOpenURL(parseSubject(request)));
            reply(true);
            break;

          case 'pickResource':
            open({
              kind: 'pickResource',
              id: request.id,
              reply: post,
              pick: parsePickResource(request),
            });
            break;

          case 'pickFile':
            open({
              kind: 'pickFile',
              id: request.id,
              reply: post,
              accept: parsePickFile(request).accept,
              uploading: false,
            });
            break;

          case 'form': {
            const form = parseForm(request);
            // Checked before anything is shown: the person sees the fields,
            // not where the result goes.
            void formPlace(store, form, now).then(
              place =>
                open({
                  kind: 'form',
                  id: request.id,
                  reply: post,
                  form,
                  place,
                }),
              (e: Error) =>
                post({
                  id: request.id,
                  error: e.message,
                  ...(e instanceof HostError ? { code: e.code } : {}),
                }),
            );
            break;
          }

          case 'environment':
            reply({
              locale: now.locale,
              placement: now.table ? 'tab' : 'page',
            });
            break;
        }
      } catch (e) {
        post({ id: request.id, error: (e as Error).message });
      }

      return true;
    },
    [open, frame, store],
  );

  /** A new file from disk, uploaded under the app, answers the ask. */
  const upload = useCallback(
    (picking: UIAsk & { kind: 'pickFile' }, file: File) => {
      const busy = { ...picking, uploading: true };
      askRef.current = busy;
      setAsk(busy);
      store.uploadFiles([file], latest.current.writeRoot).then(
        ([subject]) => finish(busy, subject ?? null),
        (e: Error) => {
          if (askRef.current !== busy) return;
          busy.reply({ id: busy.id, error: e.message });
          askRef.current = undefined;
          setAsk(undefined);
        },
      );
    },
    [store, finish],
  );

  const forwardKey = useCallback(
    (message: unknown): boolean => forwardViewKey(frame.current, message),
    [frame],
  );

  const importDocument = useCallback(
    (reading: UIAsk & { kind: 'fetchPublicDocument' }) => {
      if (askRef.current !== reading) return;

      if (!reading.isActive()) {
        finish(reading, null);

        return;
      }

      askRef.current = undefined;
      setAsk(undefined);
      void fetchPublicDocument(store, reading.url, reading.isActive).then(
        result => reading.reply({ id: reading.id, result }),
        (error: Error) =>
          reading.reply({ id: reading.id, error: error.message }),
      );
    },
    [store, finish],
  );

  const download = useCallback(
    (saving: UIAsk & { kind: 'download' }) => {
      if (askRef.current !== saving) return;
      if (saving.isActive()) saveAppDownload(saving.blob, saving.name);
      finish(saving, undefined);
    },
    [finish],
  );

  const mayLoadFile: MayLoadFile = useCallback(
    async (...file) =>
      (await latest.current.contacts?.mayLoad(...file)) ?? false,
    [],
  );

  return {
    handle,
    forwardKey,
    element: (
      <MayLoadFileContext value={contacts && mayLoadFile}>
        {ask?.kind === 'confirm' && (
          <ConfirmationDialog
            key={String(ask.id)}
            show
            title={ask.confirm.title}
            confirmLabel={ask.confirm.confirmLabel}
            theme={
              ask.confirm.danger
                ? ConfirmationDialogTheme.Alert
                : ConfirmationDialogTheme.Default
            }
            onConfirm={() => finish(ask, true)}
            onCancel={() => finish(ask, false)}
          >
            <AskedBy>Asked by {appTitle}</AskedBy>
            {ask.confirm.body && <p>{ask.confirm.body}</p>}
          </ConfirmationDialog>
        )}
        {ask?.kind === 'openExternal' && (
          <AppDestinationDialog
            key={String(ask.id)}
            appTitle={appTitle}
            destination={ask.url.href}
            action='open'
            onConfirm={() => {
              if (askRef.current !== ask) return;
              openInNewTab(ask.url);
              finish(ask, true);
            }}
            onCancel={() => finish(ask, false)}
          />
        )}
        {ask?.kind === 'fetchPublicDocument' && (
          <AppDestinationDialog
            key={String(ask.id)}
            appTitle={appTitle}
            destination={ask.url.href}
            action='import'
            onConfirm={() => importDocument(ask)}
            onCancel={() => finish(ask, null)}
          />
        )}
        {ask?.kind === 'download' && (
          <AppDestinationDialog
            key={String(ask.id)}
            appTitle={appTitle}
            destination={ask.name}
            action='download'
            onConfirm={() => download(ask)}
            onCancel={() => finish(ask, undefined)}
          />
        )}
        {ask?.kind === 'menu' && (
          <DropdownMenu
            key={String(ask.id)}
            Trigger={AutoOpenTrigger}
            anchorPoint={ask.at}
            searchable={false}
            items={menuItems(appTitle, ask.items, id => finish(ask, id))}
            bindActive={active => {
              // After a click, not before it: the item's own handler answers
              // with its id, and closing must not beat it to a `null`.
              if (!active) setTimeout(() => finish(ask, null));
            }}
          />
        )}
        {ask?.kind === 'pickResource' && (
          <PickResourceDialog
            key={String(ask.id)}
            appTitle={appTitle}
            ask={ask.pick}
            allowsReading={onPicked !== undefined}
            onPicked={subject => {
              onPicked?.(subject);
              finish(ask, subject);
            }}
            onClosed={() => setTimeout(() => finish(ask, null))}
          />
        )}
        {ask?.kind === 'pickFile' && !ask.uploading && (
          <FilePickerDialog
            key={String(ask.id)}
            show
            allowedMimes={ask.accept ? new Set(ask.accept) : undefined}
            note={<AskedBy>Asked by {appTitle}</AskedBy>}
            onResourcePicked={subject => {
              onPicked?.(subject);
              finish(ask, subject);
            }}
            onNewFilePicked={file => upload(ask, file)}
            onShowChange={show => {
              if (!show) setTimeout(() => finish(ask, null));
            }}
          />
        )}
        {ask?.kind === 'form' && (
          <AppFormDialog
            key={String(ask.id)}
            appTitle={appTitle}
            ask={ask.form}
            place={ask.place}
            onSaved={subject => finish(ask, subject)}
            onClosed={() => setTimeout(() => finish(ask, null))}
          />
        )}
        {ask?.kind === 'share' && (
          <OpenShareDialog
            key={String(ask.id)}
            subject={ask.subject}
            onClosed={() => finish(ask, true)}
          />
        )}
      </MayLoadFileContext>
    ),
  };
}

/** The fields a UI ask may carry, spread from the request's `args`. */
export type UIRequest = {
  id: number | string;
  op: string;
} & Record<string, unknown>;

type UIAsk = {
  id: number | string;
  reply: (reply: HostReply) => void;
} & (
  | { kind: 'confirm'; confirm: ConfirmAsk }
  | { kind: 'openExternal'; url: URL }
  | { kind: 'fetchPublicDocument'; url: URL; isActive: () => boolean }
  | { kind: 'download'; blob: Blob; name: string; isActive: () => boolean }
  | { kind: 'menu'; at: Point; items: MenuEntry[] }
  | { kind: 'share'; subject: string }
  | { kind: 'pickResource'; pick: PickResourceAsk }
  | { kind: 'pickFile'; accept?: string[]; uploading: boolean }
  | { kind: 'form'; form: FormAsk; place: FormPlace }
);

const UI_OPS = new Set([
  'confirm',
  'toast',
  'menu',
  'resourceMenu',
  'share',
  'openResource',
  'openExternal',
  'fetchPublicDocument',
  'download',
  'getAppLaunchInfo',
  'replaceAppRoute',
  'getPreferences',
  'setPreference',
  'environment',
  'pickResource',
  'pickFile',
  'form',
]);

/** What an ask answers when a newer one replaces it. */
function cancelledResult(ask: UIAsk): unknown {
  if (ask.kind === 'confirm' || ask.kind === 'openExternal') return false;
  if (ask.kind === 'share') return true;

  return null;
}

function menuItems(
  appTitle: string,
  entries: MenuEntry[],
  choose: (id: string) => void,
): DropdownItem[] {
  return [
    // The app's name heads every menu it opens, so its items never read as
    // the host's own.
    {
      id: '__app',
      label: appTitle,
      header: true,
      disabled: true,
      onClick: () => undefined,
    },
    'divider',
    ...entries.map(
      (entry): DropdownItem =>
        entry === 'divider'
          ? 'divider'
          : {
              id: entry.id,
              label: entry.label,
              disabled: entry.disabled,
              onClick: () => choose(entry.id),
            },
    ),
  ];
}

function subscribeFrameLoad(
  frame: React.RefObject<HTMLIFrameElement | null>,
  onLoad: () => void,
) {
  const target = frame.current;
  target?.addEventListener('load', onLoad);

  return () => target?.removeEventListener('load', onLoad);
}

function frameRect(frame: React.RefObject<HTMLIFrameElement | null>) {
  const rect = frame.current?.getBoundingClientRect();

  if (!rect) throw new Error('The app is not on screen');

  return rect;
}

/** `openResourceMenu` reads only the pointer position off its event. */
function pointerAt(point: Point): React.MouseEvent {
  return {
    clientX: point.x,
    clientY: point.y,
    preventDefault: () => undefined,
  } as React.MouseEvent;
}
