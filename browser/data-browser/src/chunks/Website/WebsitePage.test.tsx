// @vitest-environment jsdom
// @wc-ignore-file
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Resource } from '@tomic/react';
import { WebsitePage } from './WebsitePage';

const state = vi.hoisted(() => ({
  config: {} as object,
  hosting: undefined as { refreshing: boolean } | undefined,
}));

vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useStore: () => ({}),
  useCanWrite: () => true,
}));
vi.mock('@components/ResourceContextMenu', () => ({
  useCustomContextItems: () => undefined,
}));
vi.mock('@components/PageActions', () => ({
  PageActionButton: () => null,
  PageActions: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('@components/Spinner', () => ({ Spinner: () => null }));
vi.mock('@components/AI/AISidebarContext', () => ({
  useAISidebar: () => ({ askAI: () => undefined }),
  newContextItem: () => undefined,
}));
vi.mock('../AppPage/BuildingScreen', () => ({
  AskToFinish: () => null,
  BuildingScreen: () => null,
}));
vi.mock('./useWebsiteDraft', () => ({
  useWebsiteDraft: () => ({
    config: state.config,
    draft: { problems: [] },
    failure: '',
    stale: false,
  }),
}));
vi.mock('./WebsiteEditor', () => ({ WebsiteEditor: () => null }));
vi.mock('./WebsiteFrame', () => ({ WebsiteFrame: () => null }));
vi.mock('./WebsiteNotice', () => ({ WebsiteNotice: () => null }));
vi.mock('./WebsiteHosting', () => ({
  WebsiteHosting: (props: { refreshing: boolean }) => {
    state.hosting = props;

    return null;
  },
}));

afterEach(cleanup);

it.each([
  ['is being built', () => Date.now(), true],
  ['is finished', () => undefined, false],
  ['stopped being built', () => 0, false],
])(
  'waits with publishing only while it is built: a website that %s',
  (_, since, waits) => {
    state.config = {
      files: { 'index.html': '<h1>One</h1>' },
      buildingSince: since(),
    };
    render(<WebsitePage resource={{ subject: 'site' } as Resource} />);

    expect(state.hosting?.refreshing).toBe(waits);
  },
);
