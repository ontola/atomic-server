import { resourceTheme } from '@tomic/resource-ui/theme';
import { useResource } from '@tomic/react';
import { complement, setLightness } from 'polished';

import { styled } from 'styled-components';
import { ResourceCellProps } from '../Type.js';
import { useAssigneeName } from '../../TaskAssignees.js';
import { SimpleResourceLink } from './SimpleResourceLink.js';

export function AgentCell({ subject }: ResourceCellProps) {
  const resource = useResource(subject);
  // Not the title: that is a long ID for somebody without a profile name.
  const name = useAssigneeName(subject);

  return (
    <StyledLink resource={resource}>
      <span>@</span> {name}
    </StyledLink>
  );
}

const StyledLink = styled(SimpleResourceLink)`
  background-color: ${p =>
    bg(resourceTheme(p.theme).colors.main, resourceTheme(p.theme).darkMode)};
  padding-inline: 8px;
  padding-block: 1px;
  border-radius: 40px;
  color: ${p =>
    fg(resourceTheme(p.theme).colors.main, resourceTheme(p.theme).darkMode)};
  text-decoration: none;

  span {
    color: ${p => resourceTheme(p.theme).colors.textLight};
  }

  :hover {
    box-shadow: 0px 0px 0px 1px
      ${p =>
        fg(
          resourceTheme(p.theme).colors.main,
          resourceTheme(p.theme).darkMode,
        )};
  }
`;

const lightColor = (base: string) => setLightness(0.92, complement(base));

const darkColor = (base: string) => setLightness(0.25, complement(base));

const fg = (base: string, darkMode: boolean) =>
  darkMode ? lightColor(base) : darkColor(base);

const bg = (base: string, darkMode: boolean) =>
  darkMode ? darkColor(base) : lightColor(base);
