// @vitest-environment jsdom

import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Price } from './cloudServerPrice';

describe('Price', () => {
  it('keeps the served amount and renders the period as words', () => {
    const { container } = render(<Price value='€30/month' />);

    expect(container.textContent).toBe('€30 per month');
  });

  it('shows any other shape verbatim', () => {
    const { container } = render(<Price value='€300/year' />);

    expect(container.textContent).toBe('€300/year');
  });
});
