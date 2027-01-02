// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
} from '@testing-library/react';
import { PRESENCE_ACTIVITY_EVENT } from '@tomic/react';
import { forwardViewKey, useHostUI } from './hostUI';
import { FrameBridge } from '../../helpers/extensions/FrameBridge';
import { viewSession } from '../../helpers/extensions/viewSession';

const effects = vi.hoisted(() => ({
  fetch: vi.fn(),
  download: vi.fn(),
  menu: vi.fn(),
}));
vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useStore: () => ({}),
}));
vi.mock('@components/LocaleContext', () => ({
  useLocale: () => ({ locale: 'en' }),
}));
vi.mock('@hooks/useNavigateWithTransition', () => ({
  useNavigateWithTransition: () => vi.fn(),
}));
vi.mock(
  '@tomic/resource-ui/components/ResourceContextMenu/ResourceContextMenuContext',
  () => ({
    useResourceContextMenu: () => ({ openResourceMenu: effects.menu }),
  }),
);
vi.mock('@components/Share/ShareDialog', () => ({
  OpenShareDialog: () => null,
}));
vi.mock(
  '@tomic/resource-ui/components/forms/FilePicker/FilePickerDialog',
  () => ({ FilePickerDialog: () => null }),
);
vi.mock('@tomic/resource-ui/components/ConfirmationDialog', () => ({
  ConfirmationDialog: () => null,
  ConfirmationDialogTheme: {},
}));
vi.mock('@tomic/resource-ui/components/Dropdown/index', () => ({
  DropdownMenu: () => null,
}));
vi.mock('@tomic/ui/components/Dropdown/AutoOpenTrigger', () => ({
  AutoOpenTrigger: () => null,
}));
vi.mock('./hostUIDialogs', () => ({
  AppFormDialog: () => null,
  PickResourceDialog: () => null,
  AskedBy: () => null,
  AppDestinationDialog: ({ onConfirm }: { onConfirm: () => void }) => (
    <button onClick={onConfirm}>Confirm</button>
  ),
}));
vi.mock('./publicDocument', () => ({ fetchPublicDocument: effects.fetch }));
vi.mock('./appDownload', async original => ({
  ...(await original<typeof import('./appDownload')>()),
  saveAppDownload: effects.download,
}));

afterEach(() => {
  cleanup();
  effects.fetch.mockReset();
  effects.download.mockReset();
});

describe('frame-scoped import and export consent', () => {
  it.each([
    { op: 'fetchPublicDocument', restart: 'ready' },
    { op: 'download', restart: 'ready' },
    { op: 'fetchPublicDocument', restart: 'none' },
    { op: 'fetchPublicDocument', restart: 'load' },
    { op: 'download', restart: 'none' },
    { op: 'download', restart: 'load' },
  ])(
    'binds $op consent to the requesting iframe (restart=$restart)',
    async ({ op, restart }) => {
      effects.fetch.mockResolvedValue({
        text: 'page',
        url: 'https://example.com',
      });
      const frame = document.createElement('iframe');
      const frameRef = { current: null as HTMLIFrameElement | null };
      const hook = renderHook(() =>
        useHostUI({
          writeRoot: 'atomic:app',
          app: 'atomic:app',
          appTitle: 'Example app',
          mayWriteUnder: async () => true,
          requireRead: async () => undefined,
          frame: frameRef,
        }),
      );
      // AppFrame mounts its iframe only after its async source is available.
      document.body.append(frame);
      frameRef.current = frame;
      hook.rerender();
      await act(async () => {});
      const bridge = new FrameBridge(frame, (data, original) => {
        const request = data as { id: number; op: string };
        const session = viewSession(original, request.id);
        hook.result.current.handle(request, session.post, session.isActive);
      });
      const send = (data: unknown) =>
        window.dispatchEvent(
          new MessageEvent('message', { source: frame.contentWindow, data }),
        );

      try {
        act(() =>
          send({
            id: 1,
            op,
            url: 'https://example.com',
            blob: new Blob(['export']),
            name: 'notes.txt',
          }),
        );
        render(hook.result.current.element);
        // A replacement iframe document sends ready through the real bridge,
        // invalidating the session that originally requested this host dialog.
        if (restart === 'ready')
          act(() => send({ type: '__atomic_plugin_ready' }));
        if (restart === 'load')
          act(() => frame.dispatchEvent(new Event('load')));
        fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
        await act(async () => {});
        expect(effects.fetch).toHaveBeenCalledTimes(
          restart === 'none' && op === 'fetchPublicDocument' ? 1 : 0,
        );
        expect(effects.download).toHaveBeenCalledTimes(
          restart === 'none' && op === 'download' ? 1 : 0,
        );
      } finally {
        bridge.close();
        frame.remove();
      }
    },
  );
});

it('hears from a frame that somebody is using it, which keeps them present', () => {
  const heard = vi.fn();
  window.addEventListener(PRESENCE_ACTIVITY_EVENT, heard, { once: true });

  expect(forwardViewKey(null, { type: 'atomic.view.active', version: 1 })).toBe(
    true,
  );
  expect(heard).toHaveBeenCalledOnce();
});

it('opens the menu of a resource where the app asks for it', () => {
  // As the real one does with its event.
  effects.menu.mockImplementation((_, event: React.MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
  });
  const frame = { current: document.createElement('iframe') };
  frame.current.getBoundingClientRect = () => new DOMRect(10, 20, 300, 200);
  const { result } = renderHook(() =>
    useHostUI({
      writeRoot: 'atomic:app',
      app: 'atomic:app',
      appTitle: 'Example app',
      mayWriteUnder: async () => true,
      requireRead: async () => undefined,
      frame,
    }),
  );
  const reply = vi.fn();
  const subject = `atomic:${'x'.repeat(86)}`;
  act(() =>
    result.current.handle(
      { id: 1, op: 'resourceMenu', subject, at: { x: 3, y: 4 } } as never,
      reply,
      () => true,
    ),
  );

  const [[opened, { clientX, clientY }]] = effects.menu.mock.calls;
  expect([opened, clientX, clientY]).toEqual([subject, 13, 24]);
  expect(reply).toHaveBeenCalledWith(
    expect.not.objectContaining({ error: expect.anything() }),
  );
});
