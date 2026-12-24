// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { ThemeProvider } from 'styled-components';
import { SubjectField } from './SubjectField.js';

const theme = { colors: {}, fontFamily: '', radius: '' };
const show = (value: string, error?: Error) =>
  render(
    <ThemeProvider theme={theme as never}>
      <SubjectField value={value} error={error} onChange={() => undefined} />
    </ThemeProvider>,
  );

afterEach(cleanup);

it('has no field for an identifier the app made', () => {
  const { container } = show('atomic:64H21bGIHHJnzLrHC5zFI5p8l3oro7W');
  expect(container.textContent).toBe('');
});

it('still tells what is wrong with it', () => {
  show('atomic:64H21bGIHHJnzLrHC5zFI5p8l3oro7W', new Error('Taken'));
  expect(screen.getByText('Taken')).toBeTruthy();
});

it('lets a web address be chosen', () => {
  show('https://example.com/my-page');
  expect(screen.getByDisplayValue('my-page')).toBeTruthy();
});
