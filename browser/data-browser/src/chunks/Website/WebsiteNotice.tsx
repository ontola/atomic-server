import type { ReactNode } from 'react';
import { styled } from 'styled-components';
import { Row } from '@tomic/ui/components/Row';

/** One line between the bar and the page, about something to do. */
export function WebsiteNotice({
  children,
  details,
  actions,
  alert = false,
}: {
  children: ReactNode;
  /** Folded away. */
  details?: string[];
  actions?: ReactNode;
  alert?: boolean;
}): React.JSX.Element {
  return (
    <Bar role={alert ? 'alert' : 'status'}>
      <Text>
        {children}
        {!!details?.length && (
          <details>
            <summary>Details</summary>
            <ul>
              {details.map(line => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </details>
        )}
      </Text>
      <Row gap='0.5rem'>{actions}</Row>
    </Bar>
  );
}

const Bar = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem 1rem;
  padding: 0.5rem 1rem;
  border-bottom: 1px solid ${p => p.theme.colors.bg2};
  background: ${p => p.theme.colors.bg};
`;
const Text = styled.div`
  flex: 1 1 18rem;
  min-width: 0;
  overflow-wrap: anywhere;

  summary {
    cursor: pointer;
    font-size: 0.875rem;
    color: ${p => p.theme.colors.textLight};
  }

  ul {
    max-height: 10rem;
    margin: 0.25rem 0 0;
    padding: 0;
    overflow-y: auto;
    list-style: none;
    font-size: 0.875rem;
  }

  li {
    margin: 0 0 0.25rem;
  }
`;
