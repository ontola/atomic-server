import { usePluginClass } from '../chunks/PluginRuns/runScript';
import { NewAutomation } from '../chunks/PluginRuns/NewAutomation';
import { ConnectedIntegration } from '../chunks/PluginRuns/ConnectedIntegration';
import {
  CatalogApps,
  visibleCatalogApps,
} from '../chunks/PluginRuns/CatalogApps';
import {
  hasExperimentalEntries,
  useIntegrationCatalog,
} from '../chunks/PluginRuns/pluginCatalog';
import { AddMarketplaceDialog } from '../chunks/PluginRuns/AddMarketplaceDialog';
import {
  CatalogView,
  useCatalogViews,
} from '../chunks/PluginRuns/CatalogViews';
import { useMarketplaceUrls } from '@helpers/pluginCatalogUrl';
import { useIntegrationVisibility } from '@hooks/useIntegrationVisibility';
import { driveHasServer } from '@helpers/driveData';
import { parseListings, type Listing } from '@helpers/pluginListings';
import { isOriginWithoutNode } from '@helpers/originNode';
import { createRoute, redirect } from '@tanstack/react-router';
import { lazy, Suspense, useEffect, useState } from 'react';
import { styled } from 'styled-components';
import { FaGear, FaPlug } from 'react-icons/fa6';
import {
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
import { ResourceInline } from '@tomic/resource-ui/views/ResourceInline/ResourceInline';
import {
  InstallationReviewDialog,
  type PendingInstallation,
} from '../chunks/Plugins/InstallationReviewDialog';
import toast from 'react-hot-toast';
import { appRoute } from './RootRoutes';
import { pathNames, paths } from './paths';
import { Main } from '@components/Main';
import { ContainerWide } from '@tomic/ui/components/Containers';
import { Card } from '@tomic/ui/components/Card';
import { Column, Row } from '@tomic/ui/components/Row';
import { Button } from '@tomic/ui/components/Button';
import { Input } from '@tomic/ui/components/forms/InputStyles';
import { Checkbox, CheckboxLabel } from '@tomic/ui/components/forms/Checkbox';
import { useSettings } from '@helpers/AppSettings';
import { useAISidebar } from '@components/AI/AISidebarContext';
import { BUILD_APP_PROMPT } from '@components/AI/buildAppPrompt';
import { useNavigateWithTransition } from '@hooks/useNavigateWithTransition';
import { constructOpenURL } from '../helpers/navigation';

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
  const store = useStore();
  const { drive } = useSettings();
  // Opened from a workspace: new automations can belong to it.
  const { workspace, app, marketplace } = IntegrationStoreRoute.useSearch();
  const marketplaceUrls = useMarketplaceUrls();
  const { showExperimentalPlugins, showApiPlugins, setVisibility } =
    useIntegrationVisibility();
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

    if (!drive || !driveHasServer(store, drive)) {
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
  const [search, setSearch] = useState('');
  const [creating, setCreating] = useState<string>();
  const [pending, setPending] = useState<
    PendingInstallation & { entry: Listing }
  >();
  const serverUrl = store.getServerUrl();
  useEffect(() => {
    setCatalogError(undefined);

    // An origin with no node answers `/plugin-catalog` with the app's HTML.
    if (!showExperimentalPlugins || isOriginWithoutNode(serverUrl)) {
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
  }, [serverUrl, showExperimentalPlugins]);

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

  const query = search.trim().toLocaleLowerCase();
  // Only offer the toggle when the catalog has something behind it: a checkbox
  // that reveals nothing reads as broken.
  const hasExperimentalPlugins = hasExperimentalEntries(catalogEntries);
  const visible = (showExperimentalPlugins ? listings : [])?.filter(entry =>
    [entry.name, entry.description, ...entry.domains, ...entry.standards]
      .join(' ')
      .toLocaleLowerCase()
      .includes(query),
  );
  const appsShown = visibleCatalogApps(catalogEntries, {
    query,
    showExperimental: showExperimentalPlugins,
    showApi: showApiPlugins,
  }).length;
  const proxyAppDrive = showExperimentalPlugins ? drive : undefined;
  const views = useCatalogViews(query);
  const nothingToDiscover =
    catalogReady &&
    !visible?.length &&
    !appsShown &&
    !proxyAppDrive &&
    (!drive || views?.length === 0);

  return (
    <Main>
      {marketplace && !marketplaceUrls.includes(marketplace) && (
        <AddMarketplaceDialog url={marketplace} />
      )}
      <ContainerWide>
        <Column gap='2rem'>
          <Header>
            <div>
              <Icon>
                <FaPlug aria-hidden />
              </Icon>
              <h1>Apps</h1>
              <p>
                Install apps into your drive, connect integrations and keep your
                work in sync. Add automations when you need them.
              </p>
            </div>
            <Button
              subtle
              onClick={() => navigate(`${paths.appSettings}?section=apps`)}
            >
              <FaGear aria-hidden />
              App settings
            </Button>
          </Header>
          <section aria-label='Discover apps'>
            <Column gap='1rem'>
              <h2>Discover apps</h2>
              <Input
                aria-label='Search apps'
                placeholder='Search apps, integrations, domains or standards'
                value={search}
                onChange={event => setSearch(event.target.value)}
              />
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
              {(hasExperimentalPlugins || drive) && (
                <CheckboxLabel>
                  <Checkbox
                    checked={showExperimentalPlugins}
                    onChange={value =>
                      setVisibility('show-experimental-plugins', value)
                    }
                  />
                  Show experimental apps
                </CheckboxLabel>
              )}
              {nothingToDiscover && <DiscoverEmptyState searching={!!query} />}
              {proxyAppDrive && (
                <Suspense fallback={null}>
                  <ProxyCatalogApps drive={proxyAppDrive} query={query} />
                </Suspense>
              )}
              {drive && views && views.length > 0 && (
                <Column gap='0.75rem'>
                  <h2>Table views</h2>
                  {views.map(view => (
                    <CatalogView key={drive + '/' + view.id} view={view} />
                  ))}
                </Column>
              )}
              {drive && (
                <CatalogApps
                  entries={catalogEntries}
                  drive={drive}
                  query={query}
                  showExperimental={showExperimentalPlugins}
                  showApi={showApiPlugins}
                  highlight={app}
                />
              )}
              <Column gap='0.75rem'>
                {visible && visible.length > 0 && (
                  <>
                    <h2>Community apps</h2>
                    <p>
                      Published releases. Open one to review what it can do
                      before installing it into this drive, or create a draft to
                      adapt its code.
                    </p>
                  </>
                )}
              </Column>
              <Grid>
                {visible?.map(entry => (
                  <Card key={entry.subject} data-release={entry.releaseId}>
                    <Column gap='1rem'>
                      <Row justify='space-between' center>
                        <Avatar aria-hidden>{entry.emoji || <FaPlug />}</Avatar>
                        <Badge>Unverified</Badge>
                      </Row>
                      <div>
                        <h2>{entry.name}</h2>
                        <Description>{entry.description}</Description>
                      </div>
                      <Row wrapItems gap='0.4rem'>
                        {entry.domains.map(domain => (
                          <Tag key={domain}>{domain}</Tag>
                        ))}
                      </Row>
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
                      <Button
                        disabled={!drive || creating !== undefined}
                        onClick={() => openReview(entry)}
                      >
                        {creating === entry.releaseId ? 'Opening…' : 'Open'}
                      </Button>
                    </Column>
                  </Card>
                ))}
              </Grid>
              <Card>
                <Row center justify='space-between' gap='1rem' wrapItems>
                  <div>
                    <BuildTitle>
                      Missing an app? Build it yourself with AI
                    </BuildTitle>
                    <Description>
                      Describe what you want and the assistant builds it in your
                      drive. Share it, host your own marketplace, or submit it
                      to the community marketplace.
                    </Description>
                  </div>
                  <Row center gap='1rem' wrapItems>
                    <Button onClick={() => askAI({ prompt: BUILD_APP_PROMPT })}>
                      Build an app with AI
                    </Button>
                    <a
                      href='https://docs.atomicdata.dev/plugins/publishing-apps'
                      target='_blank'
                      rel='noreferrer'
                    >
                      Guide: publishing an app
                    </a>
                  </Row>
                </Row>
              </Card>
            </Column>
          </section>
          {(installed.length > 0 || installations.length > 0) && (
            <section aria-label='Your integrations'>
              <h2>Your connections</h2>
              <Grid>
                {installed.map(subject => (
                  <ConnectedIntegration
                    key={subject}
                    subject={subject}
                    drive={drive!}
                  />
                ))}
                {installations.map(subject => (
                  <Card key={subject} data-installation={subject}>
                    <ResourceInline subject={subject} />
                  </Card>
                ))}
              </Grid>
            </section>
          )}
          {drive && (
            <section aria-label='Your automations'>
              <Row center justify='space-between'>
                <h2>Your automations</h2>
                <NewAutomation
                  drive={drive}
                  connections={installed}
                  workspace={workspace}
                />
              </Row>
              {automations.length === 0 && <AutomationEmptyState />}
              <Grid>
                {automations.map(subject => (
                  <Card key={subject}>
                    <ResourceInline subject={subject} />
                  </Card>
                ))}
              </Grid>
            </section>
          )}
        </Column>
      </ContainerWide>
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
    </Main>
  );
}

const Header = styled.header`
  display: flex;
  justify-content: space-between;
  align-items: start;
  flex-wrap: wrap;
  gap: 1rem;
  padding: 2rem 0 0;
  > div {
    flex: 1 1 20rem;
  }
  > button {
    flex: none;
    white-space: nowrap;
  }
  h1 {
    margin: 0.8rem 0;
  }
  p {
    max-width: 42rem;
    color: ${p => p.theme.colors.textLight};
  }
`;
const BuildTitle = styled.h3`
  margin: 0 0 0.25rem;
  font-size: 1.05rem;
`;
const Icon = styled.div`
  color: ${p => p.theme.colors.main};
  font-size: 2rem;
`;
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
  font-weight: bold;
`;
const Badge = styled.span`
  color: ${p => p.theme.colors.textLight};
  font-size: 0.8rem;
`;
const Tag = styled.span`
  border: 1px solid ${p => p.theme.colors.bg2};
  padding: 0.2rem 0.5rem;
  border-radius: ${p => p.theme.radius};
  font-size: 0.85rem;
`;
const Description = styled.p`
  color: ${p => p.theme.colors.textLight};
  line-height: 1.5;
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

function DiscoverEmptyState({ searching }: { searching: boolean }) {
  return (
    <p>
      {searching
        ? 'No integrations match your search.'
        : 'No apps to show here.'}
    </p>
  );
}
