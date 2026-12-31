import { useState, type ComponentProps, type ReactNode } from 'react';
import { styled } from 'styled-components';
import { FaPlug } from 'react-icons/fa6';
import { Card } from '@tomic/ui/components/Card';
import { Column, Row } from '@tomic/ui/components/Row';

interface AppCardProps extends Omit<ComponentProps<typeof Card>, 'title'> {
  icon: ReactNode;
  /** Beside the icon: a version, or whether it is connected. */
  status?: ReactNode;
  name: string;
  description?: string;
  /** Shows all of a long description instead of its first lines. */
  full?: boolean;
  /** The buttons. In a row of cards they share one line at the bottom. */
  actions: ReactNode;
}

/** One app or service to add: the Apps page's and the New page's card. */
export function AppCard({
  icon,
  status,
  name,
  description,
  full,
  actions,
  children,
  ...card
}: AppCardProps): React.JSX.Element {
  return (
    <FilledCard {...card}>
      <Head justify='space-between' center>
        {icon}
        <Column gap='0' align='flex-end'>
          {status}
        </Column>
      </Head>
      <div>
        <h3>{name}</h3>
        {description && (
          <Description $full={full} title={full ? undefined : description}>
            {description}
          </Description>
        )}
      </div>
      {children}
      <Actions wrapItems center gap='0.5rem'>
        {actions}
      </Actions>
    </FilledCard>
  );
}

/** A service's own logo, or a plug when it has none that loads. */
export function ServiceIcon({ src }: { src?: string }): React.JSX.Element {
  const [failed, setFailed] = useState<string>();

  if (!src || src === failed) {
    return (
      <AppAvatar aria-hidden>
        <FaPlug />
      </AppAvatar>
    );
  }

  return (
    <LogoTile>
      <img
        src={src}
        alt=''
        loading='lazy'
        referrerPolicy='no-referrer'
        onError={() => setFailed(src)}
      />
    </LogoTile>
  );
}

/** Cards in a row are equally high; `$single` gives one card the whole width. */
export const AppGrid = styled.div<{ $single?: boolean }>`
  display: grid;
  grid-template-columns: ${p =>
    p.$single ? '1fr' : 'repeat(auto-fill, minmax(min(100%, 19rem), 1fr))'};
  gap: 1rem;
`;

export const AppAvatar = styled.div`
  display: grid;
  place-items: center;
  width: 2.8rem;
  height: 2.8rem;
  border-radius: ${p => p.theme.radius};
  background: ${p => p.theme.colors.bg2};
  font-size: 1.3rem;
`;

/** Light in both themes: many logos are black on nothing. */
const LogoTile = styled(AppAvatar)`
  background: white;
  border: 1px solid ${p => p.theme.colors.bg2};

  img {
    width: 1.7rem;
    height: 1.7rem;
    object-fit: contain;
  }
`;

export const Muted = styled.p`
  margin: 0;
  color: ${p => p.theme.colors.textLight};
  font-size: 0.9rem;
`;

const Description = styled(Muted)<{ $full?: boolean }>`
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: ${p => (p.$full ? 'none' : 3)};
  overflow: hidden;
`;

const FilledCard = styled(Card)`
  display: flex;
  flex-direction: column;
  gap: 1rem;

  h3 {
    margin: 0 0 0.25rem;
    font-size: 1rem;
  }
`;

// As tall as two lines of status, so the names in a row line up.
const Head = styled(Row)`
  min-height: 2.8rem;
  line-height: 1.4;
`;

const Actions = styled(Row)`
  margin-top: auto;
`;
