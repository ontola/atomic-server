import { styled } from 'styled-components';
import { FaPlug } from 'react-icons/fa6';
import { Card } from '@tomic/ui/components/Card';
import { Column, Row } from '@tomic/ui/components/Row';
import { ExternalLink } from '@components/ExternalLink';
import { useProxyCatalog, visibleProxyPlatforms } from './proxyCatalog';

interface ProxyCatalogAppsProps {
  /** The Apps page's search text. */
  query: string;
}

/**
 * The services the configured integration proxy can connect to, each with a
 * link to the OpenAPI document that describes it. Discovery only: the names
 * and descriptions come from the proxy's own app index, and nothing here
 * installs or runs code.
 */
export function ProxyCatalogApps({
  query,
}: ProxyCatalogAppsProps): React.JSX.Element {
  const catalog = useProxyCatalog();

  if (catalog.status === 'loading') {
    return <p aria-live='polite'>Loading integration proxy catalog…</p>;
  }

  if (catalog.status === 'error') {
    return (
      <p role='alert'>
        Could not load services from {catalog.origin}: {catalog.message}
      </p>
    );
  }

  const visible = visibleProxyPlatforms(catalog.entries, query);

  return (
    <section aria-label='Integration proxy apps'>
      <Column gap='0.75rem'>
        <h2>Services</h2>
        <p>
          Services the integration proxy at <code>{catalog.origin}</code> can
          connect to. Each links to the OpenAPI document that describes its API.
        </p>
        {visible.length === 0 && <p>No matching services.</p>}
        <Grid>
          {visible.map(entry => (
            <Card key={entry.id} data-proxy-platform={entry.id}>
              <Column gap='1rem'>
                <Row center justify='space-between'>
                  <Avatar aria-hidden>
                    <FaPlug />
                  </Avatar>
                  <Muted>Integration proxy</Muted>
                </Row>
                <div>
                  <h3>{entry.name}</h3>
                  <Description>{entry.description || entry.id}</Description>
                </div>
                <ExternalLink
                  to={
                    new URL(
                      entry.document ?? `/catalog/${entry.id}.yaml`,
                      catalog.origin,
                    ).href
                  }
                >
                  OpenAPI document
                </ExternalLink>
              </Column>
            </Card>
          ))}
        </Grid>
      </Column>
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
const Description = styled.p`
  margin: 0.25rem 0 0;
  color: ${p => p.theme.colors.textLight};
  overflow-wrap: anywhere;
`;
