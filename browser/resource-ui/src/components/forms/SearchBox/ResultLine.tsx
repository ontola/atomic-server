import { resourceTheme } from '../../../theme.js';
import {
  core,
  useArray,
  useResource,
  useString,
  type Resource,
} from '@tomic/react';
import React, { useContext, useEffect, useRef, type JSX } from 'react';
import { styled, css } from 'styled-components';
import { dataTypeIconMap } from '../../../helpers/iconMap.js';
import { termLabel } from '../../../helpers/termLabel.js';
import { OptionOverridesContext } from '../../Tag/optionOverrides.js';
import { ResourceGlyph } from '../../ResourceGlyph.js';
import { useTaskDetails } from '../../../hooks/useTaskDetails.js';
import { FaAtom, FaGlobe } from 'react-icons/fa6';
import { Row } from '@tomic/ui/components/Row';

interface ResultLineProps {
  selected: boolean;
  onMouseOver: () => void;
  onClick: () => void;
}

interface ResourceResultLineProps extends ResultLineProps {
  subject: string;
  /** Set for resources from outside the user's server; shown next to the title. */
  origin?: string;
}

export function ResultLine({
  selected,
  children,
  onMouseOver,
  onClick,
}: React.PropsWithChildren<ResultLineProps>): JSX.Element {
  const ref = useRef<HTMLLIElement>(null);
  // We need to track mouse hover state but we don't want to re-render the component on every mouse move.
  const hasMouseHover = useRef(false);

  useEffect(() => {
    if (selected && !hasMouseHover.current) {
      ref.current?.scrollIntoView({ block: 'nearest' });
    }
  }, [selected, hasMouseHover]);

  return (
    <ListItem
      selected={selected}
      ref={ref}
      tabIndex={-1}
      onMouseMove={() => {
        hasMouseHover.current = true;
        onMouseOver();
      }}
      onMouseLeave={() => (hasMouseHover.current = false)}
      onClick={onClick}
    >
      {children}
    </ListItem>
  );
}

export function ResourceResultLine({
  subject,
  origin,
  ...props
}: ResourceResultLineProps): JSX.Element {
  const resource = useResource(subject);
  const { overrides } = useContext(OptionOverridesContext);
  const [ownDescription] = useString(resource, core.properties.description);
  const task = useTaskDetails([subject]).get(subject);
  const description = task?.text || ownDescription;

  return (
    <ResultLine {...props}>
      <Row gap='1ch' center>
        <Icon resource={resource} />
        <Name>{termLabel(subject, resource.title, overrides)}</Name>
        {origin && (
          <Origin data-testid='searchbox-result-origin' title={subject}>
            <FaGlobe aria-hidden />
            {new URL(origin).host}
          </Origin>
        )}
      </Row>
      {description && (
        <Description>
          {description.slice(0, 70).trim()}
          {description.length > 70 ? '...' : ''}
        </Description>
      )}
    </ResultLine>
  );
}

type IconProps = {
  resource: Resource;
};

function Icon({ resource }: IconProps): React.ReactElement {
  const [isA] = useArray(resource, core.properties.isA);
  const [datatype] = useString(resource, core.properties.datatype);

  // Properties show their datatype icon unless they carry a custom glyph.
  const fallback = isA.includes(core.classes.property)
    ? (dataTypeIconMap.get(datatype ?? '') ?? FaAtom)
    : undefined;

  return <ResourceGlyph resource={resource} fallbackIcon={fallback} />;
}

const Description = styled.span`
  white-space: nowrap;
  color: ${({ theme }) => resourceTheme(theme).colors.textLight};
  grid-column: 2/2;
  overflow: hidden;
  text-overflow: ellipsis;
`;

export const ListItem = styled.li<{ selected: boolean; gridColumn?: string }>`
  --list-item-bg: none;
  --list-item-color: currentColor;
  --list-item-svg-color: ${({ theme }) =>
    resourceTheme(theme).colors.textLight};

  background-color: var(--list-item-bg);
  color: var(--list-item-color);
  grid-column: 1/3;
  padding: 0.5rem;
  list-style: none;
  margin: 0;
  padding-left: ${({ theme }) => resourceTheme(theme).size()};
  width: 100cqw;
  white-space: nowrap;
  display: grid;
  grid-template-columns: subgrid;
  grid-template-rows: 1fr;

  cursor: pointer;
  &:has(+ div) {
    padding-bottom: 1rem;
  }

  div + & {
    padding-top: 1rem;
  }

  svg {
    color: var(--list-item-svg-color);
    min-width: 1rem;
    height: 1rem;
  }

  ${({ selected, theme }) =>
    selected &&
    css`
      --list-item-bg: ${resourceTheme(theme).colors.mainSelectedBg};
      --list-item-color: ${resourceTheme(theme).colors.mainSelectedFg};
      --list-item-svg-color: var(--list-item-color);

      @media (prefers-contrast: more) {
        --list-item-bg: ${resourceTheme(theme).darkMode ? 'white' : 'black'};
        --list-item-color: ${resourceTheme(theme).darkMode ? 'black' : 'white'};
      }
    `}

  @container (max-width: 520px) {
    grid-column: 1/2;
  }
`;

const Origin = styled.span`
  display: inline-flex;
  align-items: center;
  gap: 0.5ch;
  flex-shrink: 0;
  font-size: 0.8em;
  padding-inline: 0.5ch;
  border-radius: ${({ theme }) => resourceTheme(theme).radius};
  border: 1px solid currentColor;
  color: var(--list-item-svg-color);

  svg {
    min-width: 0.8em;
    height: 0.8em;
  }
`;

const Name = styled.span`
  overflow: hidden;
  text-overflow: ellipsis;
`;
