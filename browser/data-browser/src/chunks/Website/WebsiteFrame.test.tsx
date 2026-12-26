// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import type { ComponentProps } from 'react';
import type { WebsiteArtifact } from './websiteExport';
import type { PreviewPage } from './useWebsitePreviewHtml';
import { WebsiteFrame } from './WebsiteFrame';

const state = vi.hoisted(() => ({ page: undefined as unknown }));
vi.mock('./useWebsitePreviewHtml', () => ({
  useWebsitePreviewHtml: () => ({ page: state.page, retry: () => undefined }),
}));

const artifact = {} as WebsiteArtifact;
const version = (id: number, edit = false): PreviewPage => ({
  id,
  html: '',
  file: 'index.html',
  artifact,
  edit,
});
const onNavigate = vi.fn();
const Frame = (props: Partial<ComponentProps<typeof WebsiteFrame>>) => (
  <WebsiteFrame
    artifact={artifact}
    pagePath='/'
    onNavigate={onNavigate}
    {...props}
  />
);
const shown = () => screen.queryByTitle<HTMLIFrameElement>('Website preview');
const next = () => screen.queryByTitle('Website is loading');

afterEach(() => {
  cleanup();
  onNavigate.mockClear();
});

// jsdom does not load `srcdoc` by itself, and has no animations.
const load = (frame: HTMLElement | null) => {
  const { contentDocument } = frame as HTMLIFrameElement;
  contentDocument!.getAnimations = () => [];

  return act(() => fireEvent.load(frame!));
};

it('shows a page without scripts and follows the links between pages', async () => {
  state.page = version(1);
  render(<Frame />);
  await load(next());

  expect(shown()!.getAttribute('sandbox')).toBe('allow-same-origin');
  expect(onNavigate).not.toHaveBeenCalled();
  vi.spyOn(shown()!.contentDocument!, 'URL', 'get').mockReturnValue(
    'about:blank#/about/',
  );
  await load(shown());
  expect(onNavigate).toHaveBeenCalledWith('/about/');
});

it('keeps the page in view until the next version is ready', async () => {
  state.page = version(1);
  const view = render(<Frame />);
  await load(next());
  const first = shown();

  state.page = version(2);
  view.rerender(<Frame />);
  expect(shown()).toBe(first);
  await load(next());
  expect(shown()).not.toBe(first);
  expect(next()).toBeNull();
});

it('never takes away the page someone types in', async () => {
  state.page = version(1, true);
  const editor = () => <span>editor</span>;
  const view = render(<Frame edit>{editor}</Frame>);
  await load(next());
  const first = shown();
  expect(screen.getByText('editor')).toBeTruthy();

  state.page = version(2, true);
  view.rerender(
    <Frame edit hold>
      {editor}
    </Frame>,
  );
  await load(next());
  expect(shown()).toBe(first);

  // Something newer is on its way: the texts would not be what is stored.
  view.rerender(
    <Frame edit stale>
      {editor}
    </Frame>,
  );
  expect(shown()).toBe(first);
  view.rerender(<Frame edit>{editor}</Frame>);
  expect(shown()).not.toBe(first);
});
