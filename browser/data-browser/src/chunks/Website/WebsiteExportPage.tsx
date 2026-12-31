import { useEffect, useState } from 'react';
import styled from 'styled-components';
import { useStore, type Resource } from '@tomic/react';
import { getAppLocale } from '@tomic/resource-ui/helpers/appLocale';
import { AtomicLink } from '@tomic/resource-ui/components/AtomicLink';
import { Button } from '@tomic/ui/components/Button';
import {
  readWebsiteExport,
  readWebsiteVersion,
  downloadWebsite,
  type WebsiteArtifact,
} from './websiteExport';
import { HostingUnavailableError } from './hostingClient';
import { WebsiteFrame } from './WebsiteFrame';

export function WebsiteExportPage({
  resource,
  deployment,
}: {
  resource: Resource;
  deployment?: string;
}) {
  const store = useStore();
  const [artifact, setArtifact] = useState<WebsiteArtifact>();
  const [error, setError] = useState('');
  const [pagePath, setPagePath] = useState('/');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setArtifact(undefined);
    setError('');
    (deployment
      ? readWebsiteVersion(store, resource.subject, deployment)
      : readWebsiteExport(store, store.getDrive()!, resource)
    )
      .then(result => {
        if (active) setArtifact(result);
      })
      .catch(cause => {
        if (!active) return;
        setError(String(cause));
        if (!(cause instanceof HostingUnavailableError))
          store.notifyError(cause);
      });

    return () => {
      active = false;
    };
  }, [store, resource, deployment, attempt]);

  return (
    <Page>
      {artifact ? (
        <>
          <header>
            <div>
              <h1>{artifact.title}</h1>
              <p>
                {`Saved version · ${new Date(artifact.createdAt).toLocaleString(getAppLocale())}`}
              </p>
            </div>
            <nav aria-label='Export actions'>
              <AtomicLink subject={artifact.project}>
                Back to website
              </AtomicLink>
              <Button
                subtle
                onClick={() => {
                  void downloadWebsite(artifact, store).catch(cause =>
                    store.notifyError(cause),
                  );
                }}
              >
                Download website
              </Button>
            </nav>
          </header>
          <WebsiteFrame
            artifact={artifact}
            pagePath={pagePath}
            onNavigate={setPagePath}
          />
        </>
      ) : error ? (
        <div role='alert'>
          <p>{error}</p>
          <Button subtle onClick={() => setAttempt(n => n + 1)}>
            Retry preview
          </Button>
        </div>
      ) : (
        <p>Loading saved preview…</p>
      )}
    </Page>
  );
}

const Page = styled.div`
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;

  header,
  nav {
    display: flex;
    align-items: center;
    gap: 0.5rem 1rem;
    flex-wrap: wrap;
  }

  header {
    justify-content: space-between;
    padding: 0.5rem 1rem;
    border-bottom: 1px solid ${p => p.theme.colors.bg2};
  }

  h1 {
    font-size: 1.25rem;
    margin: 0;
  }

  p {
    color: ${p => p.theme.colors.textLight};
    margin: 0;
  }
`;
