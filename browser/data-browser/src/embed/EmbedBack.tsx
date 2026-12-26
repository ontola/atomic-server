import type { JSX } from 'react';
import { MdArrowBack, MdArrowBackIosNew } from 'react-icons/md';
import { styled } from 'styled-components';
import { flutterChannel } from './flutterHost';

/** Height of the row at the top of the page: the breadcrumbs and the back
 * arrow (`kEmbedNavBarHeight` in the Flutter app's resource_view.dart). */
export const HEADER_HEIGHT = '36px';

/** Room the header leaves for the arrow at its left. */
export const BACK_WIDTH = '36px';

/**
 * `?back=1`: the app shows this page without a bar of its own, so the page has
 * the back arrow. In the page and not over it, so a dialog or a full-screen
 * overlay covers it like the rest of the header.
 */
export const hasBackArrow = (search: string): boolean =>
  new URLSearchParams(search).get('back') === '1';

/** Tells the app that the page's header (with its arrow) is on screen: two
 * frames later, so it is painted. No `subject`: a page of the app's own.
 * Returns the function that calls it off. */
export function reportHeader(subject?: string): () => void {
  let frame = requestAnimationFrame(() => {
    frame = requestAnimationFrame(() =>
      flutterChannel()?.postMessage(
        JSON.stringify({ method: 'header', subject }),
      ),
    );
  });

  return () => cancelAnimationFrame(frame);
}

/** The app decides where back goes: in the page's history first, then away. */
function goBack(): void {
  const channel = flutterChannel();

  if (channel) channel.postMessage(JSON.stringify({ method: 'back' }));
  else window.atomicEmbed?.back();
}

/** The app's own arrow, drawn by the page: the platform's icon in the place
 * and size of the app's `EmbedBackButton`, which stands there until this one
 * is painted. */
export function EmbedBack(): JSX.Element {
  const apple = /iPhone|iPad|Macintosh/.test(navigator.userAgent);

  return (
    <Arrow type='button' title='Back' aria-label='Back' onClick={goBack}>
      {apple ? <MdArrowBackIosNew /> : <MdArrowBack />}
    </Arrow>
  );
}

const Arrow = styled.button`
  all: unset;
  position: fixed;
  top: 0;
  left: 4px;
  /* Over the header, under every dialog and overlay. */
  z-index: 3;
  display: grid;
  place-items: center;
  width: ${BACK_WIDTH};
  height: ${HEADER_HEIGHT};
  box-sizing: border-box;
  border-radius: 50%;
  font-size: 20px;
  color: ${p => p.theme.colors.textLight};
  cursor: pointer;

  &:active {
    background: ${p => p.theme.colors.bg1};
  }

  &:focus-visible {
    outline: 2px solid ${p => p.theme.colors.main};
    outline-offset: -2px;
  }
`;
