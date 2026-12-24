// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { ThemeProvider } from 'styled-components';
import { buildTheme } from '../../styling';
import { HostingTag } from './HostingTag';

afterEach(cleanup);

it('shows the hosting label with its explanation as a tooltip', () => {
  render(
    <ThemeProvider theme={buildTheme(false, '#1A0A64')}>
      <HostingTag
        hosting={{
          kind: 'local',
          label: 'On this device',
          hint: 'Stays here.',
        }}
      />
    </ThemeProvider>,
  );

  const tag = screen.getByTestId('drive-hosting-tag');
  expect(tag.textContent).toBe('On this device');
  expect(tag.getAttribute('title')).toBe('Stays here.');
});
