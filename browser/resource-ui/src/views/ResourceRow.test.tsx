// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import {
  AtomicError,
  ErrorType,
  Resource,
  Store,
  StoreContext,
} from '@tomic/react';
import { buildTheme, ThemeProvider } from '../../test/providers';
import ResourceRow from './ResourceRow';

afterEach(cleanup);

it.each([
  [ErrorType.NotFound, 'This item could not be loaded'],
  [ErrorType.Unauthorized, 'You don’t have access to this item'],
])('says in plain words that a row failed (%s)', (type, text) => {
  const store = new Store({ serverUrl: 'https://example.com', connect: false });
  const row = new Resource('atomic:row');
  row.setError(new AtomicError('DID Resource not found locally', type));
  store.addResource(row);
  const { container } = render(
    <StoreContext.Provider value={store}>
      <ThemeProvider theme={buildTheme()}>
        <ResourceRow subject={row.subject} clickable />
      </ThemeProvider>
    </StoreContext.Provider>,
  );

  expect(screen.getByText(text)).toBeTruthy();
  // The technical message is only a tooltip.
  expect(container.textContent).toBe(text);
  const root = container.querySelector('[about="atomic:row"]');
  expect(root?.getAttribute('title')).toContain('not found locally');
});
