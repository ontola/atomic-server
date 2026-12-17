import { useLocation } from '@tanstack/react-router';
import { useCurrentAgent } from '@tomic/react';
import { LuListChecks } from 'react-icons/lu';
import { styled } from 'styled-components';
import { useNavigateWithTransition } from '../../hooks/useNavigateWithTransition';
import { paths } from '../../routes/paths';

export const Shortcut = styled.button.attrs({ type: 'button' })`
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 0.25rem;
  margin-block: 0.1875rem;
  padding: 0.4rem 0.125rem;
  min-width: 0;
  min-height: max(44px, 3.25rem);
  border: none;
  border-radius: ${p => p.theme.radius};
  background: ${p => p.theme.colors.bg1};
  color: ${p => p.theme.colors.textLight};
  font: inherit;
  font-size: 0.71875rem;
  letter-spacing: -0.015em;
  font-weight: 600;
  line-height: 1.2;
  hyphens: auto;
  overflow-wrap: anywhere;
  cursor: pointer;
  user-select: none;
  -webkit-touch-callout: none;

  svg {
    font-size: 1.125rem;
    flex-shrink: 0;
  }

  @media (hover: hover) {
    &:hover {
      background: ${p => p.theme.colors.bg2};
      color: ${p => p.theme.colors.text};
    }
  }

  &[aria-expanded='true'],
  &[aria-current='page'] {
    color: ${p => p.theme.colors.mainSelectedFg};
    background: ${p => p.theme.colors.mainSelectedBg};
    box-shadow: inset 0 0 0 1px currentColor;
  }

  &:focus-visible {
    outline: 2px solid ${p => p.theme.colors.main};
    outline-offset: 1px;
  }
`;

/** Leave enough space for labels as the user resizes the sidebar. */
export const ShortcutGrid = styled.div<{ $icons: boolean }>`
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 4.125rem), 1fr));
  column-gap: 0.375rem;
  min-width: 0;
  margin-inline: -0.25rem;
  padding-block: 0.25rem;

  ${Shortcut} > svg {
    display: ${p => (p.$icons ? 'block' : 'none')};
  }
`;

export function MyTasksShortcut({ onItemClick }: { onItemClick: () => void }) {
  const [agent] = useCurrentAgent();
  const navigate = useNavigateWithTransition();
  const active = useLocation({ select: l => l.pathname === paths.myTasks });

  if (!agent) return null;

  return (
    <Shortcut
      title='My tasks'
      aria-label='My tasks'
      aria-current={active ? 'page' : undefined}
      data-testid='sidebar-my-tasks-button'
      onClick={() => {
        navigate(paths.myTasks);
        onItemClick();
      }}
    >
      <LuListChecks aria-hidden />
      <span>Tasks</span>
    </Shortcut>
  );
}
