import { css, styled } from 'styled-components';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useRef,
} from 'react';
import { ScrollArea, ScrollViewPort } from '@tomic/ui/components/ScrollArea';
import { Column } from '@tomic/ui/components/Row';

/** How close to the bottom (px) still counts as "stuck to the bottom". */
const BOTTOM_THRESHOLD_PX = 48;

/**
 * Input that means the reader is scrolling by hand. Until one of these, every
 * scroll is the list laying out (messages loading and animating in while the
 * panel slides open), never the reader. Judging that by a clock either pulled
 * back a reader who scrolled up early, or missed content that landed late.
 */
const READER_SCROLL_EVENTS = [
  'wheel',
  'touchstart',
  'pointerdown',
  'keydown',
] as const;

const isNearBottom = (el: HTMLElement | null) =>
  !el ||
  el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_THRESHOLD_PX;

/** Scrolls to a message; the returned function ends holding the list there. */
type ShowMessage = (message: HTMLElement) => () => void;

const center = (message: HTMLElement) =>
  message.scrollIntoView({ block: 'center', behavior: 'instant' });

const ShowMessageContext = createContext<ShowMessage>(message => {
  center(message);

  return () => undefined;
});

/** For a message the chat was opened at (`focusItem`). */
export const useShowMessage = () => useContext(ShowMessageContext);

interface ChatMessagesContainerProps {
  enableAutoScroll?: boolean;
  /** Message selected by Find or opened directly from a search result. */
  activeMatch?: string;
  /** When this value changes, scroll the compact separator (or bottom) into view. */
  scrollToCompactTrigger?: number;
  /** When this value changes, force-scroll to the bottom and re-attach, e.g. after the user sends a message. */
  scrollToBottomTrigger?: number;
  fullView?: boolean;
  /** Let messages fade under the fixed header and composer in a full-page room. */
  fadeEdges?: boolean;
  /** Fit short discussions to their content and scroll longer ones. */
  compact?: boolean;
}

export const ChatMessagesContainer: React.FC<
  React.PropsWithChildren<ChatMessagesContainerProps>
> = ({
  children,
  enableAutoScroll,
  activeMatch,
  scrollToCompactTrigger,
  scrollToBottomTrigger,
  fullView,
  fadeEdges,
  compact,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  // Whether the reader has touched the list yet (see READER_SCROLL_EVENTS).
  const readerScrolledRef = useRef(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  // Whether the view is "stuck" to the bottom. The user detaches by scrolling
  // up while a message streams in, and re-attaches by scrolling back down.
  const stuckToBottomRef = useRef(true);
  // The message the chat was opened at, while it is held in view.
  const shownMessageRef = useRef<HTMLElement>(null);
  // Read the latest setting and reader position without replacing the observer.
  const shouldFollowNewMessages = useEffectEvent(
    () => enableAutoScroll && !activeMatch && stuckToBottomRef.current,
  );
  // Last observed scrollHeight: an upward move while the content shrank is
  // the browser clamping, not the reader.
  const lastScrollHeightRef = useRef(0);
  // When the viewport last changed size (the "is typing" line coming and
  // going, the keyboard opening). A scroll right after that is the browser
  // keeping scrollTop in range, not the reader.
  const resizedAtRef = useRef(0);
  // The viewport height as the ResizeObserver last saw it. Growing past it
  // in a scroll event means the scroll came from the resize, even when the
  // event beats the observer's callback.
  const viewportHeightRef = useRef(0);
  // Last observed scrollTop, used to detect scroll direction.
  const lastScrollTopRef = useRef(0);

  const scrollToBottom = () => {
    const scroller = scrollRef.current;

    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  };

  // New messages glide the list down instead of jumping, unless the reader
  // asked for less motion.
  const glideToBottom = () => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const reduced = window.matchMedia?.(
      '(prefers-reduced-motion: reduce)',
    ).matches;
    scroller.scrollTo({
      top: scroller.scrollHeight,
      behavior: reduced ? 'auto' : 'smooth',
    });
  };

  // Leaves the bottom like a search jump (`activeMatch`), but the list can
  // still be loading: only once it was shown does being at the end mean
  // following new messages again.
  const showMessage = useCallback<ShowMessage>(message => {
    shownMessageRef.current = message;
    stuckToBottomRef.current = false;
    readerScrolledRef.current = false;
    center(message);

    return () => {
      if (shownMessageRef.current !== message) return;
      shownMessageRef.current = null;
      stuckToBottomRef.current = isNearBottom(scrollRef.current);
    };
  }, []);

  const scrollToCompactSeparator = useEffectEvent(() => {
    const separators = containerRef.current?.querySelectorAll(
      '[data-compact-separator]',
    );
    const separator =
      separators && separators.length > 0
        ? separators[separators.length - 1]
        : null;

    if (separator) {
      separator.scrollIntoView({ behavior: 'instant', block: 'center' });

      return;
    }

    scrollToBottom();
  });

  useEffect(() => {
    if (scrollToCompactTrigger === undefined || scrollToCompactTrigger === 0) {
      return;
    }

    scrollToCompactSeparator();
  }, [scrollToCompactTrigger]);

  useEffect(() => {
    if (scrollToBottomTrigger === undefined || scrollToBottomTrigger === 0) {
      return;
    }

    shownMessageRef.current = null;
    stuckToBottomRef.current = true;
    scrollToBottom();
  }, [scrollToBottomTrigger]);

  useEffect(() => {
    // Initial scroll to bottom when component mounts, unless a message of it
    // was shown already.
    if (stuckToBottomRef.current) scrollToBottom();

    const scroller = scrollRef.current;

    // Start from the real sizes. From zero, the first scroll looked like the
    // viewport had grown, so a reader's first scroll up never detached.
    if (scroller) {
      lastScrollHeightRef.current = scroller.scrollHeight;
      lastScrollTopRef.current = scroller.scrollTop;
      viewportHeightRef.current = scroller.clientHeight;
    }

    // Any upward scroll detaches immediately (so a slow trackpad scroll works
    // even while tokens keep streaming in); reaching the bottom re-attaches.
    const handleScroll = () => {
      const el = scrollRef.current;

      if (!el) return;

      const top = el.scrollTop;
      const height = el.scrollHeight;
      // The browser also lowers scrollTop by itself when the content gets
      // shorter, or the viewport taller: the "Mara is typing…" line under
      // the list comes and goes with every message. That is not the reader
      // scrolling up, and treating it as one detached the chat for good: it
      // stopped following new messages although nobody had touched it.
      // A clamp always lands on the very bottom, so a scroll shortly after a
      // resize only counts as one when it ended there. Judging by time alone
      // swallowed a reader's scroll up made just after the keyboard opened.
      const atBottom = el.scrollHeight - el.clientHeight - top <= 1;
      const clamped =
        height < lastScrollHeightRef.current ||
        el.clientHeight > viewportHeightRef.current ||
        (atBottom && performance.now() - resizedAtRef.current < 150);

      if (!readerScrolledRef.current) {
        // Still laying out, or a glide knocked back: the reader has not
        // scrolled, so stay attached and keep to the newest message.
        if (stuckToBottomRef.current && !isNearBottom(el)) scrollToBottom();
      } else if (top < lastScrollTopRef.current - 1 && !clamped) {
        stuckToBottomRef.current = false;
        // Stop a glide still on its way down, or it carries on past the
        // reader and lands them back at the bottom.
        el.scrollTo({ top, behavior: 'instant' });
      } else if (isNearBottom(el)) {
        stuckToBottomRef.current = true;
      }

      lastScrollTopRef.current = top;
      lastScrollHeightRef.current = height;
    };

    scroller?.addEventListener('scroll', handleScroll, { passive: true });

    const markReaderScrolled = () => {
      readerScrolledRef.current = true;
    };

    // The scroll area's root holds the viewport and its scrollbars, so a drag
    // on the scrollbar counts too.
    const scrollArea = scroller?.parentElement;

    for (const type of READER_SCROLL_EVENTS) {
      scrollArea?.addEventListener(type, markReaderScrolled, { passive: true });
    }

    // Opening the keyboard shrinks the message viewport without adding any
    // messages. Keep the last line visible when already following the bottom;
    // leave the reading position alone when the user has scrolled up.
    // The content growing without a DOM change in this list (a message whose
    // preview or image finishes loading) is observed here too.
    const resizeObserver = new ResizeObserver(entries => {
      const el = scrollRef.current;

      if (el && entries.some(entry => entry.target === el)) {
        resizedAtRef.current = performance.now();
        viewportHeightRef.current = el.clientHeight;
      }

      if (stuckToBottomRef.current) {
        scrollToBottom();
      } else if (shownMessageRef.current && !readerScrolledRef.current) {
        center(shownMessageRef.current);
      }
    });
    if (scroller) resizeObserver.observe(scroller);
    if (containerRef.current) resizeObserver.observe(containerRef.current);

    let observer: MutationObserver | undefined;

    if (containerRef.current) {
      // Detect when new messages (or streamed tokens) are added.
      observer = new MutationObserver(mutations => {
        if (!shouldFollowNewMessages()) return;

        const hasContentChanges = mutations.some(
          mutation =>
            mutation.type === 'childList' || mutation.type === 'characterData',
        );

        if (hasContentChanges) {
          glideToBottom();
        }
      });

      observer.observe(containerRef.current, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['style', 'class'],
      });
    }

    return () => {
      scroller?.removeEventListener('scroll', handleScroll);

      for (const type of READER_SCROLL_EVENTS) {
        scrollArea?.removeEventListener(type, markReaderScrolled);
      }

      observer?.disconnect();
      resizeObserver.disconnect();
    };
  }, []);

  useEffect(() => {
    const container = containerRef.current;
    if (!activeMatch || !container) return;

    const row = Array.from(
      container.querySelectorAll<HTMLElement>('[data-chat-message]'),
    ).find(element => element.dataset.chatMessage === activeMatch);
    if (!row) return;

    // A search jump counts as scrolling by hand. Otherwise an image loading
    // or a streaming response can immediately pull the reader back down.
    readerScrolledRef.current = true;
    stuckToBottomRef.current = false;
    row.setAttribute('data-search-hit', '');
    row.scrollIntoView({ block: 'center', behavior: 'instant' });

    return () => row.removeAttribute('data-search-hit');
  }, [activeMatch]);

  return (
    <MessagesContainer
      ref={scrollRef}
      $fullView={fullView}
      $compact={compact}
      $fadeEdges={fadeEdges}
    >
      <ShowMessageContext value={showMessage}>
        <Column ref={containerRef}>{children}</Column>
      </ShowMessageContext>
    </MessagesContainer>
  );
};

/**
 * Transparent: the backdrop color comes from the surrounding surface (the
 * right panel or the full-page chat window), so chats look the same
 * everywhere instead of rendering as an inset box.
 */
const MessagesContainer = styled(ScrollArea)<{
  $fullView?: boolean;
  $compact?: boolean;
  $fadeEdges?: boolean;
}>`
  overflow: auto;
  min-height: 0;
  height: ${p => (p.$compact ? 'auto' : '100%')};

  [data-chat-message][data-search-hit] {
    outline: 2px solid ${p => p.theme.colors.main};
    outline-offset: -2px;
    border-radius: ${p => p.theme.radius};
    background: ${p => p.theme.colors.bg1};
  }
  max-height: ${p => (p.$compact ? 'min(18rem, 36dvh)' : 'none')};

  /* The viewport is what scrolls and therefore what clips, so the room for an
   * avatar's keyboard focus ring (2px + 2px offset) has to live here —
   * padding on the ScrollArea root sits outside the clip and does nothing.
   * Start only: message chips still bleed into the panel's right padding. */
  ${ScrollViewPort} {
    padding-inline-start: 4px;
    max-height: inherit;
  }

  ${p =>
    p.$fadeEdges
      ? pageMessageEdges
      : css`
          padding: ${p.$fullView ? '0.25rem 0' : p.theme.size()};

          @media (max-width: 600px) {
            padding: 0.25rem 0;
          }
        `}
`;

const pageMessageEdges = css`
  /* The padding scrolls away with the messages. At either end the first
   * and last rows sit fully inside the opaque part of the viewport. */
  ${ScrollViewPort} {
    --chat-edge: min(1.75rem, 5dvh);
    padding-block: var(--chat-edge);
    scroll-padding-block: var(--chat-edge);

    @media (forced-colors: none) and (prefers-contrast: no-preference) {
      mask-image: linear-gradient(
        to bottom,
        transparent 0.25rem,
        black var(--chat-edge),
        black calc(100% - var(--chat-edge)),
        transparent calc(100% - 0.25rem)
      );
    }
  }
`;
