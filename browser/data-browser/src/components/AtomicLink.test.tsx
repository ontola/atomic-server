// @vitest-environment jsdom
import {
  fireEvent,
  render,
  screen,
  act,
  cleanup,
} from '@testing-library/react';
import { expect, it, vi, afterEach } from 'vitest';
import { buildTheme, ThemeProvider } from '../../../resource-ui/test/providers';
import { AtomicLink } from '@tomic/resource-ui/components/AtomicLink';
import { ResourceLinkNavigationContext } from '@tomic/resource-ui/components/ResourceLinkNavigationContext';
import { IsInRTEContex } from '@tomic/resource-ui/hooks/useIsInRTE';
import { constructOpenURL, pathToURL } from '../helpers/navigation';

const originalURL = window.location.href;
const navigate = vi.fn();

afterEach(() => {
  cleanup();
  navigate.mockReset();
  window.history.replaceState(null, '', originalURL);
});

function show(subject: string, onNavigate?: () => void, inEditor = false) {
  render(
    <ThemeProvider
      theme={buildTheme()}
      hostOverrides={{
        navigateWithTransition: navigate,
        links: { constructOpenURL, pathToURL },
      }}
    >
      <ResourceLinkNavigationContext value={onNavigate}>
        <IsInRTEContex value={inEditor}>
          <AtomicLink subject={subject}>Open resource</AtomicLink>
        </IsInRTEContex>
      </ResourceLinkNavigationContext>
    </ThemeProvider>,
  );

  return screen.getByText('Open resource');
}

it('dismisses the overlay without routing to the current resource again', () => {
  window.history.replaceState(
    null,
    '',
    '/app/show?subject=did%3Aexample%3Acurrent',
  );
  const close = vi.fn();
  const link = show('did:example:current', close);
  expect(link.tabIndex).toBe(0);
  expect(fireEvent.click(link)).toBe(false);
  expect(navigate).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});

it('keeps the current local resource available for pointer actions', () => {
  window.history.replaceState(null, '', '/document?view=read#intro');
  const link = show(window.location.href);
  expect(link.getAttribute('aria-current')).toBe('page');
  expect(getComputedStyle(link).pointerEvents).not.toBe('none');
  expect(fireEvent.click(link)).toBe(false);
  expect(navigate).not.toHaveBeenCalled();
});

it.each(['ctrlKey', 'metaKey'])(
  'keeps %s clicks native without dismissing the overlay',
  key => {
    const close = vi.fn();
    const link = show(window.location.href, close);
    expect(link.getAttribute('href')).toBe(window.location.href);
    expect(fireEvent.click(link, { [key]: true })).toBe(true);
    expect(navigate).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  },
);

it('navigates to a different anchor on the same page', () => {
  window.history.replaceState(null, '', '/document?view=read#intro');
  const link = show(pathToURL('/document?view=read#details'));
  fireEvent.click(link);
  expect(navigate).toHaveBeenCalledWith('/document?view=read#details');
});

it('uses the location at click time for links in a persistent sidebar', () => {
  const link = show(pathToURL('/document'));
  window.history.replaceState(null, '', '/document');
  fireEvent.click(link);
  expect(navigate).not.toHaveBeenCalled();
});

it('only exposes a rich text link href during printing', () => {
  const subject = pathToURL('/document');
  const link = show(subject, undefined, true);
  expect(link.hasAttribute('href')).toBe(false);
  window.dispatchEvent(new Event('beforeprint'));
  expect(link.getAttribute('href')).toBe(subject);
  window.dispatchEvent(new Event('afterprint'));
  expect(link.hasAttribute('href')).toBe(false);
});

it('waits for resource navigation before dismissing the overlay', async () => {
  const close = vi.fn();
  let finish!: () => void;
  navigate.mockImplementationOnce(
    () =>
      new Promise<void>(resolve => {
        finish = resolve;
      }),
  );
  const link = show('did:example:next', close);
  expect(link.getAttribute('href')).toBe('did:example:next');
  fireEvent.click(link);
  expect(navigate).toHaveBeenCalledWith(
    '/app/show?subject=did%3Aexample%3Anext',
  );
  expect(close).not.toHaveBeenCalled();
  await act(async () => finish());
  expect(close).toHaveBeenCalledOnce();
});
