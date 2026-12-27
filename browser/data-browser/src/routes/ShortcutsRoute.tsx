import * as React from 'react';
import { styled } from 'styled-components';
import { ContainerNarrow } from '../components/Containers';
import { browserMenuHelp, listShortcutHelp } from '../actions/catalog';
import { Shortcut } from '../components/Shortcut';
import { Main } from '../components/Main';
import { createRoute } from '@tanstack/react-router';
import { pathNames } from './paths';
import { appRoute } from './RootRoutes';

export const ShortcutsRoute = createRoute({
  path: pathNames.shortcuts,
  component: () => <Shortcuts />,
  getParentRoute: () => appRoute,
});

/** List of all the keyboard shortcuts, rendered from the action registry. */
const Shortcuts: React.FunctionComponent = () => {
  const entries = listShortcutHelp();
  const browserMenu = browserMenuHelp();

  return (
    <Main>
      <ContainerNarrow>
        <h1>Keyboard shortcuts</h1>
        <h3>Global</h3>
        {entries.map(entry => (
          <p key={entry.id}>
            <Key shortcut={entry.shortcut} /> {entry.label}
          </p>
        ))}
        <h3>Documents</h3>
        <p>
          <Key shortcut={browserMenu.shortcut} /> {browserMenu.label}
        </p>
      </ContainerNarrow>
    </Main>
  );
};

const Key = styled(Shortcut)`
  font-size: 1rem;
`;
