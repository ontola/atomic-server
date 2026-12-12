import { Fragment, useEffect, useRef } from 'react';
import { FaChevronDown, FaChevronUp } from 'react-icons/fa6';
import { styled } from 'styled-components';
import type { Version } from '@tomic/react';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import { ButtonClean } from '@tomic/ui/components/Button';
import { MAIN_CONTAINER } from '@tomic/ui/helpers/containers';
import { DateTime } from '../../components/datatypes/DateTime';

const month = new Intl.DateTimeFormat('default', {
  month: 'long',
  year: 'numeric',
});

interface VersionScrollerProps {
  versions: Version[];
  index: number;
  onSelect: (version: Version) => void;
}

export function VersionScroller({
  versions,
  index,
  onSelect,
}: VersionScrollerProps) {
  const active = useRef<HTMLButtonElement>(null);
  const newer = versions[index + 1];
  const older = versions[index - 1];

  // The list switches direction when the available width changes.
  useEffect(() => {
    const button = active.current;
    if (!button?.parentElement) return;
    const observer = new ResizeObserver(() => {
      button.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
    observer.observe(button.parentElement);

    return () => observer.disconnect();
  }, [index, versions]);

  return (
    <Timeline>
      <Header>
        <h2>{`Version ${index + 1} / ${versions.length}`}</h2>
        <IconButton
          title='Newer version'
          disabled={!newer}
          onClick={() => onSelect(newer)}
        >
          <FaChevronUp />
        </IconButton>
        <IconButton
          title='Older version'
          disabled={!older}
          onClick={() => onSelect(older)}
        >
          <FaChevronDown />
        </IconButton>
      </Header>
      <Entries>
        {versions
          .map((version, i) => {
            const label = month.format(version.timestamp);
            const next = versions[i + 1];
            const key = `${version.peer}-${version.frontiers[0]?.counter ?? i}`;

            return (
              <Fragment key={key}>
                {(!next || month.format(next.timestamp) !== label) && (
                  <h3>{label}</h3>
                )}
                <Entry
                  ref={i === index ? active : undefined}
                  aria-current={i === index}
                  data-testid='version-button'
                  onClick={() => onSelect(version)}
                >
                  <span>#{i + 1}</span>
                  <span>
                    <DateTime date={new Date(version.timestamp)} />
                    {version.message && <small>{version.message}</small>}
                  </span>
                </Entry>
              </Fragment>
            );
          })
          .reverse()}
      </Entries>
    </Timeline>
  );
}

const Timeline = styled.section`
  grid-area: versions;
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  border: 1px solid ${p => p.theme.colors.bg2};
  border-radius: ${p => p.theme.radius};
  background-color: ${p => p.theme.colors.bg};
`;

const Header = styled.div`
  display: flex;
  align-items: center;
  padding: 0.5rem 0.75rem;
  border-bottom: 1px solid ${p => p.theme.colors.bg2};

  h2 {
    margin: 0 auto 0 0;
    font-size: 1rem;
  }

  @container ${MAIN_CONTAINER} (max-width: 44rem) {
    svg {
      transform: rotate(-90deg);
    }
  }
`;

const Entries = styled.div`
  overflow: auto;
  padding: 0.5rem;
  display: flex;
  flex-direction: column;
  gap: 0.25rem;

  h3 {
    margin: 0.5rem;
    color: ${p => p.theme.colors.textLight};
    font-size: 0.875rem;
  }

  @container ${MAIN_CONTAINER} (max-width: 44rem) {
    flex-direction: row;

    h3 {
      display: none;
    }
  }
`;

const Entry = styled(ButtonClean)`
  flex: none;
  max-width: 100%;
  display: flex;
  align-items: center;
  gap: 0.75rem;
  padding: 0.75rem;
  font-size: 0.9rem;
  border-radius: ${p => p.theme.radius};
  text-align: left;
  font-variant-numeric: tabular-nums;

  > span:first-child {
    font-weight: bold;
    color: ${p => p.theme.colors.textLight};
  }

  small {
    display: block;
  }

  &:hover {
    background: ${p => p.theme.colors.bg1};
  }

  &[aria-current='true'] {
    background: color-mix(
      in srgb,
      ${p => p.theme.colors.main} 10%,
      transparent
    );
    box-shadow: inset 0 0 0 1px ${p => p.theme.colors.main};

    > span:first-child {
      color: ${p => p.theme.colors.main};
    }
  }
`;
