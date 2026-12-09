// @vitest-environment jsdom
// @wc-ignore-file
import type { PropsWithChildren } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { canvas, dataBrowser } from '@tomic/lib';

const fixture = vi.hoisted(() => ({
  canvasEvaluations: 0,
  resource: {
    subject: 'https://example.com/ordinary',
    loading: false,
    error: undefined,
    hasClasses: () => false,
  },
  classes: [] as string[],
}));

vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useResource: () => fixture.resource,
  useStore: () => ({ getDrive: () => undefined }),
  useArray: () => [fixture.classes],
  useString: () => [undefined],
}));
vi.mock('@chunks/Website/useWebsiteClass', () => ({
  useWebsiteClass: () => undefined,
}));
vi.mock('@chunks/PluginRuns/PluginSection', () => ({
  useIsPlugin: () => false,
}));
vi.mock('@chunks/PluginRuns/useDriveClass', () => ({
  useAppClass: () => undefined,
}));
vi.mock('@components/CustomViewProvider', () => ({
  useCustomViews: () => ({
    loading: false,
    getPluginForClass: () => undefined,
  }),
}));
vi.mock('../components/Main', () => ({
  Main: ({ children }: PropsWithChildren) => <main>{children}</main>,
}));
vi.mock('./ErrorPage', () => ({
  default: () => null,
  ErrorBoundary: ({ children }: PropsWithChildren) => children,
}));
vi.mock('../components/Spinner', () => ({
  Spinner: () => <div role='progressbar' />,
}));
vi.mock('../components/ForkBar', () => ({ ForkBar: () => null }));
vi.mock('../components/PendingForks', () => ({ PendingForks: () => null }));
vi.mock('@chunks/PluginRuns/ImportResolutionNotice', () => ({
  ImportResolutionNotice: () => null,
}));
vi.mock('./DocumentPage', () => ({
  DocumentPage: () => <p>ordinary resource</p>,
}));
vi.mock('./Canvas/CanvasPage', () => {
  fixture.canvasEvaluations++;

  return {
    CanvasPage: ({ resource }: { resource: { subject: string } }) => (
      <p>canvas resource: {resource.subject}</p>
    ),
  };
});

const { default: ResourcePage } = await import('./ResourcePage');

afterEach(cleanup);

it('loads Canvas only when a canvas resource is selected, preserving resource dispatch', async () => {
  expect(fixture.canvasEvaluations).toBe(0);
  fixture.classes = [dataBrowser.classes.document];
  const { rerender } = render(
    <ResourcePage subject={fixture.resource.subject} />,
  );
  expect(await screen.findByText('ordinary resource')).toBeTruthy();
  expect(fixture.canvasEvaluations).toBe(0);

  fixture.resource = {
    ...fixture.resource,
    subject: 'https://example.com/canvas',
  };
  fixture.classes = [canvas.classes.canvas];
  rerender(<ResourcePage subject={fixture.resource.subject} />);
  expect(screen.getByRole('progressbar')).toBeTruthy();
  expect(
    await screen.findByText('canvas resource: https://example.com/canvas'),
  ).toBeTruthy();
  expect(fixture.canvasEvaluations).toBe(1);

  fixture.resource = {
    ...fixture.resource,
    subject: 'https://example.com/next',
  };
  fixture.classes = [dataBrowser.classes.document];
  rerender(<ResourcePage subject={fixture.resource.subject} />);
  expect(await screen.findByText('ordinary resource')).toBeTruthy();
  expect(fixture.canvasEvaluations).toBe(1);
});
