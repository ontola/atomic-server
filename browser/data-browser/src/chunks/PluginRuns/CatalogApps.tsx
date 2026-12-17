import { useCallback, useEffect, useRef, useState } from 'react';
import { styled } from 'styled-components';
import toast from 'react-hot-toast';
import {
  catalogAppState,
  installCatalogApp,
  installCatalogPackage,
  publishCatalogPackage,
  readConnectionSubjects,
  readInstalledCatalogApps,
  updateCatalogApp,
  updateCatalogPackage,
  useStore,
  type CatalogApp,
  type CatalogPackage,
  type JSONValue,
  type PublishedCatalogPackage,
  type InstalledCatalogApp,
} from '@tomic/react';
import { Card } from '@tomic/ui/components/Card';
import { Column, Row } from '@tomic/ui/components/Row';
import { Button } from '@tomic/ui/components/Button';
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
import {
  InstallationReviewDialog,
  UPDATE_VERB,
  type PendingInstallation,
} from '../Plugins/InstallationReviewDialog';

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
  options: { query: string; showExperimental: boolean; showApi: boolean },
): CatalogEntry[] {
  return entries
    .filter(
      entry =>
        (entry.app || entry.plugin) &&
        entry.enabled &&
        entry.listed &&
        (!entry.experimental || options.showExperimental) &&
        (!entry.requiresApiPlugins || options.showApi),
    )
    .map(entry => ({ entry, item: offeredItem(entry) }))
    .filter(({ item }) =>
      [item.name, item.description ?? '', item.id]
        .join(' ')
        .toLocaleLowerCase()
        .includes(options.query),
    )
    .map(({ entry }) => entry);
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
  entries,
  drive,
  query,
  showExperimental,
  showApi,
  highlight,
}: {
  /** An app (shortname) to scroll to and mark, from a shared link. */
  highlight?: string;
  entries: CatalogEntry[];
  drive: string;
  query: string;
  showExperimental: boolean;
  showApi: boolean;
}): React.JSX.Element | null {
  const store = useStore();
  const navigate = useNavigateWithTransition();
  const [installed, setInstalled] = useState<InstalledCatalogApp[]>([]);
  const [busy, setBusy] = useState<string>();
  const [sharing, setSharing] = useState<CatalogEntry>();
  const [shareDialogProps, showShare, , shareOpen] = useDialog();
  const highlighted = useRef<HTMLDivElement>(null);
  // A packaged plugin published to this node, waiting for the person to
  // review what it asks for. `subject` is set when it updates an install.
  const [reviewing, setReviewing] = useState<{
    published: PublishedCatalogPackage;
    pending: PendingInstallation;
    subject?: string;
  }>();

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

  const apps = visibleCatalogApps(entries, {
    query,
    showExperimental,
    showApi,
  });
  const found = apps.some(entry => offeredItem(entry).id === highlight);

  useEffect(() => {
    if (found) highlighted.current?.scrollIntoView?.({ block: 'center' });
  }, [found]);

  if (apps.length === 0) return null;

  const install = async (app: CatalogApp) => {
    setBusy(app.id);

    try {
      const created = await installCatalogApp(store, { drive, app });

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

  /**
   * Downloads and verifies a packaged plugin, publishes it to this node as a
   * Release (shared by every Installation of that version), and opens the
   * review. Nothing is installed until the person confirms there.
   */
  const reviewPackage = async (pkg: CatalogPackage, subject?: string) => {
    setBusy(pkg.id);

    try {
      const published = await publishCatalogPackage(store, { drive, pkg });
      setReviewing({
        published,
        subject,
        pending: {
          review: published.review,
          release: published.release,
          title: pkg.name,
          description: pkg.description,
          emoji: pkg.emoji,
        },
      });
    } catch (error) {
      toast.error(String(error instanceof Error ? error.message : error));
    } finally {
      setBusy(undefined);
    }
  };

  const confirmPackage = async (
    _pending: PendingInstallation,
    config: JSONValue | undefined,
    grants: string[],
  ) => {
    if (!reviewing) return;
    const { published, subject } = reviewing;

    if (subject) {
      await updateCatalogPackage(store, { drive, subject, published, grants });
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
  };

  const update = async (app: CatalogApp, subject: string) => {
    setBusy(app.id);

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
        <h2>Catalog</h2>
        <p>
          Every app here is a published version, and installing checks its code
          against the catalog before anything is saved. Some apps run in their
          own frame and keep their rows in a table of their own. Others are
          shared plugins that show you what they ask for before you install
          them.
        </p>
        <Grid>
          {apps.map(entry => {
            const app = offeredItem(entry);
            const mine = installed.find(i => i.id === app.id);
            // An entry that switched between a drive app and a plugin can't
            // update the other kind in place, so it offers Open only.
            const sameKind =
              !mine || mine.kind === (entry.plugin ? 'plugin' : 'app');
            const state = sameKind ? catalogAppState(app, mine) : 'other-kind';
            const onInstall = () =>
              entry.plugin ? reviewPackage(entry.plugin) : install(entry.app!);
            const onUpdate = () =>
              entry.plugin
                ? reviewPackage(entry.plugin, mine!.subject)
                : update(entry.app!, mine!.subject);

            return (
              <Card
                key={app.id}
                data-catalog-app={app.id}
                highlight={app.id === highlight}
                data-highlighted={app.id === highlight || undefined}
                ref={app.id === highlight ? highlighted : undefined}
              >
                <Column gap='1rem'>
                  <Row justify='space-between' center>
                    <Avatar aria-hidden>{app.emoji ?? '🧩'}</Avatar>
                    <Muted>
                      {!mine
                        ? `Version ${app.version}`
                        : sameKind
                          ? `Installed ${mine.version ?? '(unknown version)'}`
                          : 'Installed (different kind)'}
                    </Muted>
                  </Row>
                  <div>
                    <h3>{app.name}</h3>
                    {app.description && <Muted>{app.description}</Muted>}
                  </div>
                  <Row wrapItems gap='0.5rem'>
                    {state === 'install' ? (
                      <Button
                        disabled={busy !== undefined}
                        onClick={onInstall}
                        aria-label={`Install ${app.name}`}
                      >
                        {busy === app.id ? 'Installing…' : 'Install'}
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
                      <Button disabled={busy !== undefined} onClick={onUpdate}>
                        {busy === app.id
                          ? 'Updating…'
                          : `Update to ${app.version}`}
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
                  </Row>
                </Column>
              </Card>
            );
          })}
        </Grid>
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
      <InstallationReviewDialog
        pending={reviewing?.pending}
        onClose={() => setReviewing(undefined)}
        onInstall={confirmPackage}
        verb={reviewing?.subject ? UPDATE_VERB : undefined}
      />
    </section>
  );
}

const Grid = styled.div`
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 19rem), 1fr));
  gap: 1rem;
  align-items: start;
`;
const Avatar = styled.div`
  display: grid;
  place-items: center;
  width: 2.8rem;
  height: 2.8rem;
  border-radius: ${p => p.theme.radius};
  background: ${p => p.theme.colors.bg2};
  font-size: 1.3rem;
`;
const Muted = styled.p`
  margin: 0;
  color: ${p => p.theme.colors.textLight};
  font-size: 0.9rem;
`;
