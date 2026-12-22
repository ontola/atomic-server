// @vitest-environment jsdom
// @wc-ignore-file
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { StatusButton } from './StatusButton';

vi.mock('@tomic/ui/components/Button', () => ({
  Button: ({
    subtle: _subtle,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & { subtle?: boolean }) => (
    <button {...props} />
  ),
}));

afterEach(cleanup);

describe('StatusButton', () => {
  it('offers Pause for an active installation', () => {
    const onChange = vi.fn();
    render(<StatusButton status='active' saving={false} onChange={onChange} />);

    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));

    expect(onChange).toHaveBeenCalledWith('paused');
  });

  it.each([
    ['paused', 'Resume'],
    ['draft', 'Install'],
  ] as const)('offers %s → active as "%s"', (status, label) => {
    const onChange = vi.fn();
    render(<StatusButton status={status} saving={false} onChange={onChange} />);

    fireEvent.click(screen.getByRole('button', { name: label }));

    expect(onChange).toHaveBeenCalledWith('active');
  });

  // The new status is already set locally while it saves. Showing Resume
  // then reads as done, but a reload before the server confirms shows the
  // old status for several seconds.
  it('shows Saving, not the next action, until the change is confirmed', () => {
    render(<StatusButton status='paused' saving onChange={vi.fn()} />);

    expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Saving…' })).toHaveProperty(
      'disabled',
      true,
    );
  });

  it('offers nothing for a revoked installation', () => {
    const { container } = render(
      <StatusButton status='revoked' saving={false} onChange={vi.fn()} />,
    );

    expect(container.textContent).toBe('');
  });
});
