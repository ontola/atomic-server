// @wc-ignore-file
/** Whether the host is drawn light or dark. */
export type ColorScheme = 'light' | 'dark';

/** Transport and lifetime only. Adapters must authorize before reading or writing. */
export interface FrameSession {
  isActive(): boolean;
  post(message: unknown): void;
  watch(key: string, subscribe: () => () => void): void;
  unwatch(key: string): void;
}

/**
 * What the host knows about the document in a frame. It belongs to the frame
 * element, not to one bridge: a bridge that is replaced while the document
 * stays (an effect that re-runs) must not forget how far that document got.
 */
interface FrameDocument {
  /** The `src` and `srcdoc` the host gave the frame for this document. */
  source: string;
  loads: number;
  ready: boolean;
  /** The frame showed a second document the host did not put there. */
  ended: boolean;
  /** Host end of the private channel, once the document asked for one. */
  port?: MessagePort;
}

const documents = new WeakMap<object, FrameDocument>();

/** Only the host can change these attributes, so they name the host's document. */
function sourceOf(frame: HTMLIFrameElement): string {
  return `${frame.getAttribute?.('src') ?? ''}\n${frame.getAttribute?.('srcdoc') ?? ''}`;
}

/**
 * One owner for null-origin iframe messaging, theme and subscription cleanup.
 *
 * A frame keeps its window when it navigates, so `event.source` alone does not
 * say that a message comes from the document the host loaded. The bridge
 * therefore serves one document per `src`/`srcdoc`: a second `load` or a
 * second ready message ends it for good. A page shell that announces itself
 * with `port: true` is answered with a private `MessagePort`, and from then on
 * only that port is heard; a port stays with the document that received it.
 */
export class FrameBridge {
  private generation = 0;
  private closed = false;
  private subscriptions = new Map<string, () => void>();

  constructor(
    private frame: HTMLIFrameElement,
    private handle: (data: unknown, session: FrameSession) => void,
    private css = '',
    private host: Pick<
      Window,
      'addEventListener' | 'removeEventListener'
    > = window,
    private onReady?: () => void,
    /** The host wrote the shell itself and knows it asks for a port. */
    private portOnly = false,
  ) {
    host.addEventListener('message', this.receive);
    frame.addEventListener('load', this.loaded);
    this.document().port?.addEventListener('message', this.receivePort);
  }

  /** The state of the document the host last put in the frame. */
  private document(): FrameDocument {
    const source = sourceOf(this.frame);
    let state = documents.get(this.frame);

    if (!state || state.source !== source) {
      // The host navigated the frame: a new document, a new start.
      state?.port?.close();
      if (state) this.release();
      state = { source, loads: 0, ready: false, ended: false };
      documents.set(this.frame, state);
    }

    return state;
  }

  private end(state: FrameDocument): void {
    state.ended = true;
    state.port?.close();
    state.port = undefined;
    this.release();
  }

  private colorScheme: ColorScheme | undefined;

  /**
   * The host's theme: its stylesheet, and whether it is light or dark, so an
   * app does not have to guess that from a background colour.
   */
  setStyle(css: string, colorScheme?: ColorScheme): void {
    this.css = css;
    if (colorScheme) this.colorScheme = colorScheme;
    if (this.closed || this.document().ended) return;
    // The theme is not an answer to anything, and the shell listens for it
    // on its window, so it does not travel on the port.
    this.frame.contentWindow?.postMessage(
      {
        type: '__atomic_style',
        css,
        ...(this.colorScheme ? { colorScheme: this.colorScheme } : {}),
      },
      '*',
    );
  }

  /** Says something to the frame that is no answer. */
  post(message: unknown): void {
    this.session().post(message);
  }

  private session(): FrameSession {
    const generation = this.generation;
    const target = this.frame.contentWindow;
    const state = this.document();
    const active = () =>
      !this.closed &&
      !state.ended &&
      generation === this.generation &&
      target === this.frame.contentWindow &&
      state === documents.get(this.frame);

    return {
      isActive: active,
      post: message => {
        if (!active()) return;
        if (state.port) state.port.postMessage(message);
        else target?.postMessage(message, '*');
      },
      watch: (key, subscribe) => {
        if (active() && !this.subscriptions.has(key))
          this.subscriptions.set(key, subscribe());
      },
      unwatch: key => {
        if (!active()) return;
        this.subscriptions.get(key)?.();
        this.subscriptions.delete(key);
      },
    };
  }

  private receive = (event: MessageEvent): void => {
    if (
      this.closed ||
      !this.frame.contentWindow ||
      event.source !== this.frame.contentWindow
    )
      return;
    const data: unknown = event.data;
    if (!data || typeof data !== 'object') return;
    const state = this.document();
    if (state.ended) return;

    if ('type' in data && data.type === '__atomic_plugin_ready') {
      // A document announces itself once. Whoever says it again is another
      // document in the same window.
      if (state.ready) {
        this.end(state);

        return;
      }

      state.ready = true;
      this.release();

      if ('port' in data && data.port === true) {
        const channel = new MessageChannel();
        state.port = channel.port1;
        channel.port1.addEventListener('message', this.receivePort);
        channel.port1.start();
        this.frame.contentWindow.postMessage({ type: '__atomic_port' }, '*', [
          channel.port2,
        ]);
      }

      this.setStyle(this.css);
      this.onReady?.();

      return;
    }

    // Once there is a port, the window carries nothing but the theme.
    if (state.port || this.portOnly) return;

    this.handle(data, this.session());
  };

  private receivePort = (event: MessageEvent): void => {
    if (this.closed || this.document().ended) return;
    const data: unknown = event.data;
    if (!data || typeof data !== 'object') return;

    this.handle(data, this.session());
  };

  private loaded = (): void => {
    const state = this.document();
    if (state.ended) return;

    // The host's document loads once. Another load is a page the frame went
    // to by itself, which gets no theme and no answers.
    if (++state.loads > 1) {
      this.end(state);

      return;
    }

    this.setStyle(this.css);
  };

  private release(): void {
    this.generation++;
    this.subscriptions.forEach(unsubscribe => unsubscribe());
    this.subscriptions.clear();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.host.removeEventListener('message', this.receive);
    this.frame.removeEventListener('load', this.loaded);
    // The port stays with the document; the next bridge on this frame takes it.
    documents
      .get(this.frame)
      ?.port?.removeEventListener('message', this.receivePort);
    this.release();
  }
}
