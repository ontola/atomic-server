// @wc-ignore-file
import { afterEach, beforeEach, vi } from 'vitest';
import { isViewRequest } from '@tomic/plugin';
import type { FrameSession } from '@helpers/extensions/FrameBridge';
import {
  AppCheck,
  checkClient,
  checkEmptyAndFilled,
  type AppVerdict,
  type FrameCheck,
} from './appCheck';
import { AppTry, type TryStep } from './appTry';
import type { CheckedApp } from './checkBridge';

export type View = (given: {
  root: HTMLElement;
  store: unknown;
}) => Promise<void>;

/** What nobody awaited goes to the window too, but in jsdom to the process. */
let rejected: ((reason: unknown) => void) | undefined;
let others: NodeJS.UnhandledRejectionListener[] = [];

/** Opens an app as the page around its frame does. */
async function open(view: View, frame: FrameCheck, times: { count: number }) {
  const listeners: ((event: { data: unknown }) => void)[] = [];
  const tell = (data: object) =>
    listeners.forEach(listener => listener({ data }));
  const session = {
    post: (reply: Record<string, unknown>) =>
      setTimeout(() =>
        tell(
          reply.__atomicChanged
            ? {
                type: 'atomic.view.change',
                version: 1,
                subject: reply.__atomicChanged,
              }
            : reply.type
              ? reply
              : { type: 'atomic.view.response', version: 1, ...reply },
        ),
      ),
  } as unknown as FrameSession;
  const port = {
    addEventListener: (_: string, listener: (typeof listeners)[number]) =>
      listeners.push(listener),
    start: () => undefined,
    postMessage: (message: Record<string, unknown>) => {
      // Without an answer, as from the frame of the host (`AppFrame.tsx`).
      if (message.type === 'atomic.view.request' && !isViewRequest(message))
        return;
      frame.handle(
        message.type === 'atomic.view.request'
          ? {
              ...(message.args as object),
              __atomic: true,
              id: message.id,
              op: message.op,
            }
          : message,
        session,
      );
    },
  };
  vi.stubGlobal('__atomicHostPort', Promise.resolve(port));
  // What a timer throws goes to the window, where the page tells the host.
  vi.stubGlobal('reportError', (e: Error) =>
    port.postMessage({
      type: '__atomic_plugin_error',
      message: e.message,
      stack: e.stack,
    }),
  );
  rejected = reason =>
    port.postMessage({
      type: '__atomic_plugin_error',
      message: (reason as Error)?.message ?? String(reason),
      stack: (reason as Error)?.stack,
    });
  document.body.innerHTML = '<div id="root"></div>';
  const { store } = await import(
    /* @vite-ignore */ `data:text/javascript,${encodeURIComponent(`${checkClient(frame)}\n// ${++times.count}`)}`
  );
  const root = document.getElementById('root')!;

  try {
    await view({ root, store });
    port.postMessage({
      type: '__atomic_plugin_rendered',
      children: root.childElementCount,
    });
  } catch (e) {
    frame.failed((e as Error).message, (e as Error).stack);
  }
}

const opened = { count: 0 };

/** Takes steps in an app, with the client, the store and the driver of a check. */
export const tryView = (of: CheckedApp, view: View, steps: TryStep[]) =>
  new AppTry(of, steps, frame => void open(view, frame, opened)).run();

/** Opens it and presses its buttons, as when its code was written. */
export const checkView = (of: CheckedApp, view: View) =>
  new Promise<AppVerdict>(resolve => {
    void open(view, new AppCheck(of, resolve), opened);
  });

/** The same, and once more with made-up rows. */
export const checkViewTwice = async (of: CheckedApp, view: View) =>
  (await checkEmptyAndFilled(of, frame => void open(view, frame, opened)))
    .verdict;

// Each app gets a clock on top of the one that is there (`checkClock.js`), and
// here they all share a window.
const { setTimeout: later, clearTimeout: notLater } = window;
const { setInterval: often, clearInterval: notOften } = window;
const realDate = window.Date;
const realNow = performance.now;

/** jsdom as far as an app needs it. Call it once in a test file. */
export function useAppPage() {
  beforeEach(() => {
    others = process.listeners('unhandledRejection');
    process.removeAllListeners('unhandledRejection');
    process.on('unhandledRejection', reason => rejected?.(reason));
    // jsdom lays nothing out, has no innerText and no clock to skip.
    vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(
      function (this: Element) {
        return (this.closest('[hidden]') ? [] : [{}]) as never;
      },
    );
    Object.defineProperty(HTMLElement.prototype, 'innerText', {
      configurable: true,
      get(this: HTMLElement) {
        const shown = this.cloneNode(true) as HTMLElement;
        shown
          .querySelectorAll('style, [hidden]')
          .forEach(each => each.remove());

        return shown.textContent;
      },
    });
  });

  afterEach(() => {
    process.removeAllListeners('unhandledRejection');
    others.forEach(each => process.on('unhandledRejection', each));
    Object.assign(window, {
      setTimeout: later,
      clearTimeout: notLater,
      setInterval: often,
      clearInterval: notOften,
      Date: realDate,
    });
    performance.now = realNow;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
}
