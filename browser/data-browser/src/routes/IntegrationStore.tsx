import { usePluginClass } from '../chunks/PluginRuns/runScript';
import { NewAutomation } from '../chunks/PluginRuns/NewAutomation';
import { ConnectedIntegration } from '../chunks/PluginRuns/ConnectedIntegration';
import {
  AppAvatar,
  AppCard,
  AppGrid,
  Muted,
} from '../chunks/PluginRuns/AppCard';
import {
  CatalogAppCard,
  CatalogApps,
  offeredItem,
  visibleCatalogApps,
} from '../chunks/PluginRuns/CatalogApps';
import {
  hasExperimentalEntries,
  serviceConnector,
  useIntegrationCatalog,
  type CatalogEntry,
} from '../chunks/PluginRuns/pluginCatalog';
import { AddMarketplaceDialog } from '../chunks/PluginRuns/AddMarketplaceDialog';
import { useMarketplaceUrls } from '@helpers/pluginCatalogUrl';
import { useIntegrationVisibility } from '@hooks/useIntegrationVisibility';
import { driveHasServer } from '@helpers/driveData';
import { parseListings, type Listing } from '@helpers/pluginListings';
import { isOriginWithoutNode } from '@helpers/originNode';
import { createRoute, redirect } from '@tanstack/react-router';
import { lazy, Suspense, useEffect, useState } from 'react';
import { styled } from 'styled-components';
import { FaArrowLeft, FaGear, FaPlug } from 'react-icons/fa6';
import {
  useCurrentAgent,
  useStore,
  core,
  server,
  findSchema,
  pluginSchema,
  readConnectionSubjects,
  installRelease,
  installationIdentifier,
  readInstallationReview,
  DEFAULT_INSTALLATION_NAMESPACE,
  RUNTIME_JS,
  type JSONValue,
  type PublishedRelease,
} from '@tomic/react';
import {
  InstallationReviewDialog,
  type PendingInstallation,
} from '../chunks/Plugins/InstallationReviewDialog';
import toast from 'react-hot-toast';
import { appRoute } from './RootRoutes';
import { pathNames, paths } from './paths';
import { Main } from '@components/Main';
import {
  PanelPage,
  PanelCreate,
  PanelResourceRow,
  PanelList,
  PanelEmpty,
} from '@components/PanelPage/PanelPage';
import {
  usePanelSearch,
  useFilteredResources,
} from '@components/PanelPage/usePanelSearch';
import { Panel } from '@components/SideBar/usePanelList';
import { Card } from '@tomic/ui/components/Card';
import { Column, Row } from '@tomic/ui/components/Row';
import { Button } from '@tomic/ui/components/Button';
import { Checkbox, CheckboxLabel } from '@tomic/ui/components/forms/Checkbox';
import { useSettings } from '@helpers/AppSettings';
import { useAISidebar } from '@components/AI/AISidebarContext';
import { BUILD_APP_PROMPT } from '@components/AI/buildAppPrompt';
import { useNavigateWithTransition } from '@hooks/useNavigateWithTransition';
import { showWebAI } from '../embed/settings';
import { constructOpenURL } from '../helpers/navigation';
import { signInPath } from '../helpers/returnPath';

const ProxyCatalogApps = lazy(() =>
  import('../chunks/PluginRuns/ProxyCatalogApps').then(module => ({
    default: module.ProxyCatalogApps,
  })),
);

function validateAppsSearch(search: Record<string, unknown>) {
  return {
    workspace:
      typeof search.workspace === 'string' ? search.workspace : undefined,
    // A shared app link: `?app=<shortname>[&marketplace=<catalog url>]`.
    app: typeof search.app === 'string' ? search.app : undefined,
    marketplace:
      typeof search.marketplace === 'string' ? search.marketplace : undefined,
    // Experimental apps in view for this visit only, as the Get started task
    // "Connect an app" opens the page. The setting is left as it is.
    experimental:
      search.experimental === true || search.experimental === 'true'
        ? true
        : undefined,
  };
}

export const IntegrationStoreRoute = createRoute({
  getParentRoute: () => appRoute,
  path: pathNames.apps,
  component: IntegrationStore,
  validateSearch: validateAppsSearch,
});

/**
 * The page used to be "Integrations" at /app/integrations. Old links, and the
 * integration proxy, which only returns there, land on Apps with their search.
 */
export const LegacyIntegrationsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: pathNames.integrations,
  validateSearch: validateAppsSearch,
  beforeLoad: ({ search }) => {
    throw redirect({ to: paths.apps, search, replace: true });
  },
});

function IntegrationStore(): React.JSX.Element {
  const { app, marketplace } = IntegrationStoreRoute.useSearch();
  const marketplaceUrls = useMarketplaceUrls();
  const { showApiPlugins } = useIntegrationVisibility();
  const { entries, ready } = useIntegrationCatalog();
  // A link to one app shows it whether or not experimental apps are listed.
  const linked = visibleCatalogApps(entries, {
    showExperimental: true,
    showApi: showApiPlugins,
  }).find(entry => offeredItem(entry).id === app);
  const unknownMarketplace =
    marketplace && !marketplaceUrls.includes(marketplace);

  return (
    <Main>
      {unknownMarketplace && <AddMarketplaceDialog url={marketplace} />}
      {app && (linked || !ready) ? (
        // An earlier marketplace that still has to answer wins, so wait.
        <LinkedApp entry={ready ? linked : undefined} />
      ) : (
        <AllApps missing={unknownMarketplace ? undefined : app} />
      )}
    </Main>
  );
}

/** The page behind a link to one app: only that app. */
function LinkedApp({
  entry,
}: {
  /** Undefined while the catalog loads. */
  entry: CatalogEntry | undefined;
}): React.JSX.Element {
  const { drive } = useSettings();
  const [agent] = useCurrentAgent();
  const navigate = useNavigateWithTransition();
  const setSearch = IntegrationStoreRoute.useNavigate();

  return (
    <PanelPage
      panel={Panel.Apps}
      action={
        <Button
          subtle
          onClick={() =>
            void setSearch({
              search: previous => ({ ...previous, app: undefined }),
            })
          }
        >
          <FaArrowLeft aria-hidden />
          All apps
        </Button>
      }
    >
      {!entry ? (
        <p role='status'>Loading app…</p>
      ) : drive && agent ? (
        <CatalogApps bare full entries={[entry]} drive={drive} />
      ) : (
        // Nobody to install it for yet. Starting takes no account, and comes
        // back here.
        <CatalogAppCard
          full
          entry={entry}
          actions={
            <Button onClick={() => navigate(signInPath(window.location))}>
              Get started
            </Button>
          }
        />
      )}
    </PanelPage>
  );
}

function AllApps({
  missing,
}: {
  /** The app a link asked for, that no marketplace has. */
  missing: string | undefined;
}): React.JSX.Element {
  const store = useStore();
  const { drive } = useSettings();
  // Opened from a workspace: new automations can belong to it.
  const { workspace, experimental } = IntegrationStoreRoute.useSearch();
  const setSearch = IntegrationStoreRoute.useNavigate();
  const visibility = useIntegrationVisibility();
  const { showApiPlugins, setVisibility } = visibility;
  const showExperimentalPlugins =
    visibility.showExperimentalPlugins || !!experimental;
  const {
    entries: catalogEntries,
    ready: catalogReady,
    errors: catalogEntriesErrors,
  } = useIntegrationCatalog();
  // The ontology can hydrate after this page mounts on a full navigation.
  const pluginClass = usePluginClass(drive);
  const navigate = useNavigateWithTransition();
  const { askAI } = useAISidebar();
  const [listings, setListings] = useState<Listing[]>();
  const [installed, setInstalled] = useState<string[]>([]);
  const [installations, setInstallations] = useState<string[]>([]);
  const [automations, setAutomations] = useState<string[]>([]);
  const [error, setError] = useState<string>();
  const [catalogError, setCatalogError] = useState<string>();
  useEffect(() => {
    let active = true;

    // Without a server (an unhosted drive, an origin with no node) there is
    // nothing to query, and so no connections yet.
    if (!drive || !driveHasServer(store, drive)) {
      setInstalled([]);
      setAutomations([]);

      return;
    }

    void findSchema(store, drive, pluginSchema())
      .then(async schema => {
        const subjects = pluginClass
          ? await readConnectionSubjects(
              store,
              drive,
              core.properties.isA,
              pluginClass,
            )
          : [];
        const resources = await Promise.all(
          subjects.map(subject => store.getResource(subject)),
        );
        const usage = schema.properties?.['automation-integrations'];

        if (active) {
          setInstalled(
            resources
              .filter(resource => !usage || !resource.get(usage))
              .map(resource => resource.subject),
          );
          setAutomations(
            resources
              .filter(resource => usage && resource.get(usage))
              .map(resource => resource.subject),
          );
        }
      })
      .catch(reason => {
        if (active) setError(String(reason));
      });

    return () => {
      active = false;
    };
  }, [store, drive, pluginClass]);
  useEffect(() => {
    let active = true;

    if (
      !drive ||
      (!store.isUnhostedDrive(drive) &&
        isOriginWithoutNode(store.getServerUrl()))
    ) {
      setInstallations([]);

      return;
    }

    // Installations are the installed form for both runtimes; connections
    // above are the drafts and the legacy plugin-script installs.
    void readConnectionSubjects(
      store,
      drive,
      core.properties.isA,
      server.classes.installation,
    )
      .then(subjects => {
        if (active) setInstallations(subjects);
      })
      .catch(reason => {
        if (active) setError(String(reason));
      });

    return () => {
      active = false;
    };
  }, [store, drive]);
  const search = usePanelSearch();
  const [creating, setCreating] = useState<string>();
  const [pending, setPending] = useState<
    PendingInstallation & { entry: Listing }
  >();
  const serverUrl = store.getServerUrl();
  // Community apps are Releases on this server, which only installs them in a
  // drive it hosts. An origin with no node answers with the app's HTML.
  const hasServer = drive
    ? driveHasServer(store, drive)
    : !isOriginWithoutNode(serverUrl);
  useEffect(() => {
    setCatalogError(undefined);

    if (!showExperimentalPlugins || !hasServer) {
      setListings(showExperimentalPlugins ? [] : undefined);

      return;
    }

    const controller = new AbortController();
    void fetch(`${serverUrl}/plugin-catalog`, { signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error(await response.text());
        const entries = parseListings(await response.json());
        if (!controller.signal.aborted) setListings(entries);
      })
      .catch(reason => {
        if (!controller.signal.aborted) setCatalogError(String(reason));
      });

    return () => controller.abort();
  }, [serverUrl, showExperimentalPlugins, hasServer]);

  const fetchRelease = async (id: string): Promise<PublishedRelease> => {
    const response = await fetch(
      `${serverUrl}/plugin-package/${encodeURIComponent(id)}`,
    );
    if (!response.ok) throw new Error(await response.text());

    return (await response.json()) as PublishedRelease;
  };

  /** Opening a Listing: fetch its release and review it before installing. */
  const openReview = async (entry: Listing) => {
    if (!drive) return;
    setCreating(entry.releaseId);

    try {
      const release = await fetchRelease(entry.releaseId);
      setPending({
        entry,
        review: readInstallationReview({ ...release, id: entry.releaseId }),
        release: { url: entry.release, id: entry.releaseId },
        title: entry.name,
        description: entry.description,
        emoji: entry.emoji ?? undefined,
      });
    } catch (reason) {
      toast.error(String(reason));
    } finally {
      setCreating(undefined);
    }
  };

  const install = async (
    p: PendingInstallation,
    config: JSONValue | undefined,
    grants: string[],
  ) => {
    if (!drive) return;
    const subject = await installRelease(store, {
      drive,
      release: p.release,
      name: p.review.name ?? installationIdentifier(p.title ?? 'plugin'),
      namespace: p.review.namespace ?? DEFAULT_INSTALLATION_NAMESPACE,
      description: p.review.description ?? p.description,
      version: p.review.version,
      config,
      grants,
    });
    navigate(constructOpenURL(subject));
  };

  /** Drafts remain the authoring form: a copy of the source you can edit. */
  const createDraft = async (entry: Listing) => {
    if (!drive) return;
    const release = await fetchRelease(entry.releaseId);

    if (!release.source) {
      throw new Error('Only JS releases can be opened as an editable draft');
    }

    const { createPlugin } = await import('../chunks/PluginRuns/runScript');
    const subject = await createPlugin(
      store,
      { drive, parent: drive },
      entry.name,
      release.source,
      release.schemas ?? {},
    );

    if (entry.emoji) {
      const resource = await store.getResource(subject);
      await resource.set(
        'https://atomicdata.dev/properties/emoji',
        entry.emoji,
      );
      await resource.save();
    }

    navigate(constructOpenURL(subject));
  };

  // Only offer the toggle when something is behind it: a checkbox that
  // reveals nothing reads as broken.
  const hasExperimentalPlugins = hasExperimentalEntries(catalogEntries);
  const visible = search.filter(
    showExperimentalPlugins ? (listings ?? []) : [],
    entry => [
      entry.name,
      entry.description,
      ...entry.domains,
      ...entry.standards,
    ],
  );
  const apps = search.filter(
    visibleCatalogApps(catalogEntries, {
      showExperimental: showExperimentalPlugins,
      showApi: showApiPlugins,
    }),
    entry => {
      const item = offeredItem(entry);

      return [item.name, item.description, item.id];
    },
  );
  const connections = useFilteredResources(search, installed);
  const releases = useFilteredResources(search, installations);
  const workflows = useFilteredResources(search, automations);
  const noResults =
    !connections.length && !releases.length && !workflows.length;
  // The integration proxy's services are experimental. They are listed only
  // when the catalog has a plugin that connects them: without it a card
  // would lead nowhere.
  const connector = drive ? serviceConnector(catalogEntries) : undefined;
  const showServices = showExperimentalPlugins && !!connector;
  const nothingToDiscover =
    catalogReady &&
    (!showExperimentalPlugins || listings || catalogError) &&
    noResults &&
    !visible.length &&
    !apps.length &&
    !showServices;

  return (
    <>
      <PanelPage
        panel={Panel.Apps}
        search={search}
        action={
          <Button
            subtle
            onClick={() => navigate(`${paths.appSettings}?section=apps`)}
          >
            <FaGear aria-hidden />
            App settings
          </Button>
        }
        create={
          showWebAI() && (
            <PanelCreate onClick={() => askAI({ prompt: BUILD_APP_PROMPT })}>
              Build with AI
            </PanelCreate>
          )
        }
      >
        <Section aria-label='Discover apps'>
          <Column gap='1rem'>
            {missing && <p role='status'>The app “{missing}” was not found.</p>}
            {error && <Card role='alert'>{error}</Card>}
            {catalogEntriesErrors.map(message => (
              <Card key={message} role='alert'>
                {message}
              </Card>
            ))}
            {!catalogReady && <p>Loading apps…</p>}
            {showExperimentalPlugins && catalogError && (
              <Card role='alert'>{catalogError}</Card>
            )}
            {showExperimentalPlugins && !listings && !catalogError && (
              <p>Loading integrations…</p>
            )}
            {(hasExperimentalPlugins || connector) && (
              <CheckboxLabel>
                <Checkbox
                  checked={showExperimentalPlugins}
                  onChange={value => {
                    setVisibility('show-experimental-plugins', value);
                    if (!value && experimental)
                      void setSearch({
                        search: previous => ({
                          ...previous,
                          experimental: undefined,
                        }),
                        replace: true,
                      });
                  }}
                />
                Show experimental apps
              </CheckboxLabel>
            )}
            {nothingToDiscover && (
              <PanelEmpty search={search} title='No apps to show here.' />
            )}
            {showServices && drive && connector && (
              <Suspense fallback={null}>
                <ProxyCatalogApps
                  query={search.term}
                  drive={drive}
                  connector={connector}
                />
              </Suspense>
            )}
            {drive && <CatalogApps entries={apps} drive={drive} />}
            {visible.length > 0 && (
              <>
                <h2>Community apps</h2>
                <p>
                  Published releases. Open one to review what it can do before
                  installing it into this drive, or create a draft to adapt its
                  code.
                </p>
                <AppGrid>
                  {visible.map(entry => (
                    <AppCard
                      key={entry.subject}
                      data-release={entry.releaseId}
                      icon={
                        <AppAvatar aria-hidden>
                          {entry.emoji || <FaPlug />}
                        </AppAvatar>
                      }
                      status={<Muted>Unverified</Muted>}
                      name={entry.name}
                      description={entry.description}
                      actions={
                        <Button
                          disabled={
                            !drive ||
                            (!!creating && creating !== entry.releaseId)
                          }
                          loading={
                            creating === entry.releaseId
                              ? 'Opening…'
                              : undefined
                          }
                          onClick={() => !creating && openReview(entry)}
                        >
                          Open
                        </Button>
                      }
                    >
                      {entry.domains.length > 0 && (
                        <Row wrapItems gap='0.4rem'>
                          {entry.domains.map(domain => (
                            <Tag key={domain}>{domain}</Tag>
                          ))}
                        </Row>
                      )}
                      {entry.standards.length > 0 && (
                        <details>
                          <summary>Linked standards</summary>
                          <ul>
                            {entry.standards
                              .filter(standard =>
                                /^https?:\/\//i.test(standard),
                              )
                              .map(standard => (
                                <li key={standard}>
                                  <a
                                    href={standard}
                                    target='_blank'
                                    rel='noreferrer'
                                  >
                                    {standard}
                                  </a>
                                </li>
                              ))}
                          </ul>
                        </details>
                      )}
                      <details>
                        <summary>Publisher and release</summary>
                        <Identity>
                          {entry.publisher}
                          <br />
                          {entry.release}
                        </Identity>
                      </details>
                    </AppCard>
                  ))}
                </AppGrid>
              </>
            )}
          </Column>
        </Section>
        {(connections.length > 0 || releases.length > 0) && (
          <Section aria-label='Your integrations'>
            <h2>Your connections</h2>
            {connections.length > 0 && (
              <AppGrid>
                {connections.map(subject => (
                  <ConnectedIntegration
                    key={subject}
                    subject={subject}
                    drive={drive!}
                  />
                ))}
              </AppGrid>
            )}
            {releases.length > 0 && (
              <PanelList items={releases}>
                {subject => (
                  <PanelResourceRow
                    key={subject}
                    subject={subject}
                    data-installation={subject}
                  />
                )}
              </PanelList>
            )}
          </Section>
        )}
        {drive && (!search.term || workflows.length > 0) && (
          <Section aria-label='Your automations'>
            <Row center wrapItems justify='space-between'>
              <h2>Your automations</h2>
              <NewAutomation
                subtle
                drive={drive}
                connections={installed}
                workspace={workspace}
              />
            </Row>
            <PanelList items={workflows} empty={<AutomationEmptyState />}>
              {subject => <PanelResourceRow key={subject} subject={subject} />}
            </PanelList>
          </Section>
        )}
        {!search.term && (
          <a
            href='https://docs.atomicdata.dev/plugins/publishing-apps'
            target='_blank'
            rel='noreferrer'
          >
            Guide: publishing an app
          </a>
        )}
      </PanelPage>
      <InstallationReviewDialog
        pending={pending}
        onClose={() => setPending(undefined)}
        onInstall={install}
        secondary={
          pending && pending.review.runtime === RUNTIME_JS
            ? {
                label: 'Create draft',
                onClick: () => createDraft(pending.entry),
              }
            : undefined
        }
      />
    </>
  );
}

const Section = styled.section`
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
  & + & {
    border-top: 1px solid ${p => p.theme.colors.bg2};
    padding-top: 1.25rem;
  }
  h3 {
    font-size: 1rem;
    margin: 0;
  }
  h2 {
    font-size: 1.125rem;
    margin: 0;
  }
  p {
    color: ${p => p.theme.colors.textLight};
  }
`;
const Tag = styled.span`
  border: 1px solid ${p => p.theme.colors.bg2};
  padding: 0.2rem 0.5rem;
  border-radius: ${p => p.theme.radius};
  font-size: 0.85rem;
`;
const Identity = styled.p`
  overflow-wrap: anywhere;
  font-size: 0.8rem;
  color: ${p => p.theme.colors.textLight};
`;

function AutomationEmptyState() {
  return (
    <p>
      No automations yet. Create one to respond to events from your connected
      apps.
    </p>
  );
}
