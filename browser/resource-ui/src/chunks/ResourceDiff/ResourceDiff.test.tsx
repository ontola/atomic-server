// @vitest-environment jsdom
// @wc-ignore-file
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { Store } from '@tomic/lib';
import {
  Datatype,
  StoreContext,
  type Property,
  type Resource,
} from '@tomic/react';
import { buildTheme, ThemeProvider } from '../../../test/providers';
import { ChangeSwitcher } from './ResourceDiff.js';

afterEach(cleanup);

const PICTURE = 'https://example.com/a.png';
// With two slashes it is a link in the text, not a mention.
const PERSON = 'https:/example.com/ann';

const holding = (text: string) => ({ get: () => text }) as unknown as Resource;

it('shows a change without asking another server for what is in it', () => {
  const store = new Store({ connect: false });
  const asked = vi.spyOn(store, 'getResourceLoading');
  const { container } = render(
    <StoreContext.Provider value={store}>
      <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
        <ChangeSwitcher
          property={{ datatype: Datatype.MARKDOWN } as Property}
          oldResource={holding('Hello')}
          newResource={holding(
            `Hello\n\n![a](${PICTURE})\n\n[@id="${PERSON}" label="Ann"]`,
          )}
        />
      </ThemeProvider>
    </StoreContext.Provider>,
  );

  expect(container.querySelector('img')).toBeNull();
  expect(screen.getByText(PICTURE).closest('a')).not.toBeNull();
  expect(screen.getByText('Ann').closest('a')).toBeNull();
  expect(JSON.stringify(asked.mock.calls)).not.toContain('example.com');
});
