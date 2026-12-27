// @vitest-environment jsdom
// @wc-ignore-file
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { ThemeProvider, type DefaultTheme } from 'styled-components';
import { PublicAccess } from './PublicAccess';

vi.mock('@tomic/react', () => ({
  useResource: () => undefined,
  useTitle: () => ['Parent'],
}));

afterEach(cleanup);

const theme = { colors: {} } as unknown as DefaultTheme;

const show = (level: 'off' | 'read' | 'write', noServer: boolean) =>
  render(
    <ThemeProvider theme={theme}>
      <PublicAccess level={level} classLabel='File' noServer={noServer} />
    </ThemeProvider>,
  );

describe('PublicAccess', () => {
  it.each(['off', 'read', 'write'] as const)(
    'does not promise a public link without a server (%s)',
    level => {
      const { queryByText } = show(level, true);

      expect(queryByText(/other people cannot open/)).not.toBeNull();
      expect(queryByText(/Anyone can/)).toBeNull();
    },
  );

  it('says anyone can open it when a server hosts it', () => {
    const { queryByText } = show('read', false);

    expect(queryByText('Anyone can open it without joining')).not.toBeNull();
  });
});
