import { useCallback, useEffect, useState, type ReactNode } from 'react';
import toast from 'react-hot-toast';
import {
  catalogAppState,
  installCatalogApp,
  installCatalogPackage,
  readConnectionSubjects,
  readInstalledCatalogApps,
  updateCatalogApp,
  updateCatalogPackage,
  useStore,
  type CatalogApp,
  type CatalogPackage,
  type InstalledCatalogApp,
} from '@tomic/react';
import { Column } from '@tomic/ui/components/Row';
import { Button } from '@tomic/ui/components/Button';
import { VisuallyHidden } from '@tomic/ui/components/VisuallyHidden';
import { ShareLink } from '@components/ShareLink';
import {
  Dialog,
  DialogContent,
  DialogTitle,
  useDialog,
} from '@tomic/resource-ui/components/Dialog/index';
import { FaShareNodes } from 'react-icons/fa6';
import { defaultPluginCatalogUrl } from '@helpers/pluginCatalogUrl';
import { paths } from '../../routes/paths';
import { constructOpenURL } from '../../helpers/navigation';
import { useNavigateWithTransition } from '@hooks/useNavigateWithTransition';
import { handOverAppKey } from '@chunks/AppPage/appAgent';
import type { CatalogEntry } from './pluginCatalog';
import { AppAvatar, AppCard, AppGrid, Muted } from './AppCard';
import { usePackageReview } from './usePackageReview';

/** What a card shows: a drive app or a packaged plugin, read the same way. */
export function offeredItem(entry: CatalogEntry): CatalogApp | CatalogPackage {
  return (entry.app ?? entry.plugin)!;
}

/**
 * The link that opens the Apps page on one app. An app from a marketplace
 * other than the primary one also names it, so the visitor can add it first.
 */
export function appShareLink(
  origin: string,
  shortname: string,
  catalogUrl: string | undefined,
  primaryUrl: string,
): string {
  const url = new URL(paths.apps, origin);
  url.searchParams.set('app', shortname);

  if (catalogUrl && catalogUrl !== primaryUrl) {
    url.searchParams.set('marketplace', catalogUrl);
  }

  return url.href;
}

/** The catalog's app entries this visitor is offered, under the same gates as the rest of the page. */
export function visibleCatalogApps(
  entries: CatalogEntry[],
  options: { query?: string; showExperimental: boolean; showApi: boolean },
): CatalogEntry[] {
  const query = options.query?.trim().toLocaleLowerCase() ?? '';

  return entries.filter(
    entry =>
      (entry.app || entry.plugin) &&
      entry.enabled &&
      entry.listed &&
      (!entry.experimental || options.showExperimental) &&
      (!entry.requiresApiPlugins || options.showApi) &&
      (!query ||
        [
          offeredItem(entry).name,
          offeredItem(entry).description ?? '',
          offeredItem(entry).id,
        ]
          .join(' ')
          .toLocaleLowerCase()
          .includes(query)),
  );
}

/**
 * Drive apps (`app-module` entries) and packaged plugins (`plugin-package`
 * entries) offered by the plugin catalog: install one, open it, and move it to
 * the catalog's version when that is newer. A packaged plugin is published to
 * this node as one Release per version and goes through the Installation
 * review, so the person approves its grants.
 *
 * Installing downloads the module the entry names, refuses it unless its bytes
 * match the entry's integrity hash, and makes an ordinary app from it — the
 * same app, table, schema and identity the New menu makes. So nothing here is
 * specific to any one app, and an installed app is edited, shared and deleted
 * like any other.
 */
export function CatalogApps({
  entries: apps,
  drive,
  bare,
  full,
}: {
  entries: CatalogEntry[];
  drive: string;
  /** Only the cards: the New page's search gives them its own heading. */
  bare?: boolean;
  /** Whole descriptions, for a page about one app. */
  full?: boolean;
}): React.JSX.Element | null {
  const store = useStore();
  const navigate = useNavigateWithTransition();
  const [installed, setInstalled] = useState<InstalledCatalogApp[]>([]);
  // The app being installed or updated, and the step it is at.
  const [busy, setBusy] = useState<{ id: string; step: Step }>();
  const [sharing, setSharing] = useState<CatalogEntry>();
  const [shareDialogProps, showShare, , shareOpen] = useDialog();
  const refresh = useCallback(
    () =>
      readInstalledCatalogApps(store, drive, property =>
        readConnectionSubjects(store, drive, property),
      ).then(setInstalled),
    [store, drive],
  );

  useEffect(() => {
    refresh().catch(() => setInstalled([]));
  }, [refresh]);

  // Packaged plugins go through the Installation review. The context is the
  // Installation an update moves, or undefined for a new install.
  const { review, dialog } = usePackageReview<string | undefined>({
    drive,
    isUpdate: subject => subject !== undefined,
    onApprove: async ({ published, context: subject, config, grants }) => {
      if (subject) {
        await updateCatalogPackage(store, {
          drive,
          subject,
          published,
          grants,
        });
        await refresh();

        return;
      }

      const created = await installCatalogPackage(store, {
        drive,
        published,
        grants,
        config,
      });
      navigate(constructOpenURL(created));
    },
  });

  if (apps.length === 0) return null;

  const install = async (app: CatalogApp) => {
    setBusy({ id: app.id, step: 'download' });

    try {
      const created = await installCatalogApp(store, {
        drive,
        app,
        onCreate: () => setBusy({ id: app.id, step: 'create' }),
      });

      // As for an app from the New menu, failed key handovers stay encrypted
      // locally and resume when this node reconnects and resources have synced.
      try {
        await handOverAppKey(store, {
          drive,
          app: created.app,
          secret: created.secret,
        });
      } catch (error) {
        store.notifyError(error);
      }

      navigate(constructOpenURL(created.app));
    } catch (error) {
      toast.error(String(error instanceof Error ? error.message : error));
    } finally {
      setBusy(undefined);
    }
  };

  const reviewPackage = async (pkg: CatalogPackage, subject?: string) => {
    setBusy({ id: pkg.id, step: 'download' });

    try {
      await review(pkg, subject);
    } catch (error) {
      toast.error(String(error instanceof Error ? error.message : error));
    } finally {
      setBusy(undefined);
    }
  };

  const update = async (app: CatalogApp, subject: string) => {
    setBusy({ id: app.id, step: 'update' });

    try {
      await updateCatalogApp(store, { drive, subject, app });
      await refresh();
    } catch (error) {
      toast.error(String(error instanceof Error ? error.message : error));
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <section aria-label='Catalog'>
      <Column gap='0.75rem'>
        {!bare && (
          <>
            <h2>Catalog</h2>
            <p>
              Every app here is a published version, and installing checks its
              code against the catalog before anything is saved. Some apps run
              in their own frame and keep their rows in a table of their own.
              Others are shared plugins that show you what they ask for before
              you install them.
            </p>
          </>
        )}
        <AppGrid $single={full}>
          {apps.map(entry => {
            const app = offeredItem(entry);
            const mine = installed.find(i => i.id === app.id);
            // An entry that switched between a drive app and a plugin can't
            // update the other kind in place, so it offers Open only.
            const sameKind =
              !mine || mine.kind === (entry.plugin ? 'plugin' : 'app');
            const state = sameKind ? catalogAppState(app, mine) : 'other-kind';
            const progress =
              busy?.id === app.id ? stepLabel(busy.step) : undefined;
            const busyElsewhere = !!busy && !progress;
            // The busy button keeps its colour and focus, so it can be
            // pressed again; that does nothing.
            const onInstall = () =>
              !busy &&
              (entry.plugin
                ? reviewPackage(entry.plugin)
                : install(entry.app!));
            const onUpdate = () =>
              !busy &&
              (entry.plugin
                ? reviewPackage(entry.plugin, mine!.subject)
                : update(entry.app!, mine!.subject));

            return (
              <CatalogAppCard
                key={app.id}
                entry={entry}
                full={full}
                status={
                  !mine
                    ? undefined
                    : sameKind
                      ? `Installed ${mine.version ?? '(unknown version)'}`
                      : 'Installed (different kind)'
                }
                actions={
                  <>
                    {state === 'install' ? (
                      <Button
                        disabled={busyElsewhere}
                        loading={progress}
                        onClick={onInstall}
                        aria-label={`Install ${app.name}`}
                      >
                        Install
                      </Button>
                    ) : (
                      <Button
                        subtle
                        onClick={() =>
                          navigate(constructOpenURL(mine!.subject))
                        }
                        aria-label={`Open ${app.name}`}
                      >
                        Open
                      </Button>
                    )}
                    {state === 'update' && (
                      <Button
                        disabled={busyElsewhere}
                        loading={progress}
                        onClick={onUpdate}
                      >
                        Update to {app.version}
                      </Button>
                    )}
                    <Button
                      ghost
                      onClick={() => {
                        setSharing(entry);
                        showShare();
                      }}
                      aria-label={`Share ${app.name}`}
                    >
                      <FaShareNodes /> Share
                    </Button>
                  </>
                }
              />
            );
          })}
        </AppGrid>
        <VisuallyHidden role='status'>
          {busy && stepLabel(busy.step)}
        </VisuallyHidden>
      </Column>
      <Dialog {...shareDialogProps} width='30rem'>
        {shareOpen && sharing && (
          <>
            <DialogTitle>
              <h1>Share {offeredItem(sharing).name}</h1>
            </DialogTitle>
            <DialogContent>
              <ShareLink
                url={appShareLink(
                  window.location.origin,
                  offeredItem(sharing).id,
                  sharing.catalogUrl,
                  defaultPluginCatalogUrl,
                )}
                qrAlt={`QR code for the ${offeredItem(sharing).name} link`}
              />
            </DialogContent>
          </>
        )}
      </Dialog>
      {dialog}
    </section>
  );
}

type Step = 'download' | 'create' | 'update';

function stepLabel(step: Step): string {
  switch (step) {
    case 'download':
      return 'Downloading…';
    case 'create':
      return 'Creating the app…';
    case 'update':
      return 'Updating…';
  }
}

/** The card of a catalog entry, with the buttons that fit who looks at it. */
export function CatalogAppCard({
  entry,
  status,
  full,
  actions,
}: {
  entry: CatalogEntry;
  /** What this drive has of it. The offered version when it has none. */
  status?: string;
  full?: boolean;
  actions: ReactNode;
}): React.JSX.Element {
  const app = offeredItem(entry);

  return (
    <AppCard
      data-catalog-app={app.id}
      icon={<AppAvatar aria-hidden>{app.emoji ?? '🧩'}</AppAvatar>}
      name={app.name}
      description={app.description}
      full={full}
      status={
        <>
          {entry.experimental && <Muted>Experimental</Muted>}
          <Muted>{status ?? `Version ${app.version}`}</Muted>
        </>
      }
      actions={actions}
    />
  );
}
