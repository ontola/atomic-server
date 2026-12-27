import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { styled } from 'styled-components';
import { Button } from '@tomic/ui/components/Button';
import { Column } from '@tomic/ui/components/Row';
import { linkedPage } from './previewHtml';
import {
  useWebsitePreviewHtml,
  type PreviewPage,
} from './useWebsitePreviewHtml';
import type { WebsiteArtifact } from './websiteExport';

/** What an editor over the page needs to know of it. */
export interface WebsiteView<T extends WebsiteArtifact = WebsiteArtifact> {
  page: PreviewPage<T>;
  frame: HTMLIFrameElement;
  /** Scrolls in place of the page, which has no events of its own. */
  scroller: HTMLElement;
  /** As tall as the page, for the editor to say. */
  sheet: HTMLElement;
}

interface WebsiteFrameProps<T extends WebsiteArtifact> {
  artifact: T;
  pagePath: string;
  onNavigate(path: string): void;
  /** `artifact` was built to be edited. */
  edit?: boolean;
  /** Keep what is on screen, also when there is something newer. */
  hold?: boolean;
  /** There is something newer still to be built: an edited page waits for it. */
  stale?: boolean;
  /** Goes over a page that can be edited. */
  children?: (view: WebsiteView<T>) => ReactNode;
}

/**
 * Shows a page of a built website, as big as the element around it. No scripts
 * run inside it: the app only reads and changes its DOM. A newer version loads
 * out of sight and then takes the place of the old one, at the same height.
 */
export function WebsiteFrame<T extends WebsiteArtifact>({
  artifact,
  pagePath,
  onNavigate,
  edit = false,
  hold = false,
  stale = false,
  children,
}: WebsiteFrameProps<T>) {
  const { page, error, retry } = useWebsitePreviewHtml(
    artifact,
    pagePath,
    edit,
  );
  const [shown, setShown] = useState<WebsiteView<T>>();
  const [loaded, setLoaded] = useState<PreviewPage<T>>();
  const scroller = useRef<HTMLDivElement>(null);
  const sheet = useRef<HTMLDivElement>(null);
  const frames = useRef(new Map<number, HTMLIFrameElement>());
  const next = page === shown?.page ? undefined : page;
  const waits = hold || (stale && !!shown?.page.edit);

  // In one step with the render that finds it loaded: a click between the two
  // would start typing in a frame that is about to go.
  useLayoutEffect(() => {
    if (!next || loaded !== next || waits) return;
    const frame = frames.current.get(next.id);
    if (!frame || !scroller.current || !sheet.current) return;
    if (shown?.page.file === next.file) continueFrom(shown.frame, frame);
    setShown({
      page: next,
      frame,
      scroller: scroller.current,
      sheet: sheet.current,
    });
  }, [next, loaded, waits, shown]);

  if (error)
    return (
      <Column role='alert'>
        <p>{error}</p>
        <Button subtle onClick={retry}>
          Retry preview
        </Button>
      </Column>
    );

  return (
    <Box>
      <Scroller ref={scroller}>
        <Sheet ref={sheet}>
          <Stage $still={!!shown?.page.edit}>
            {[shown?.page, next].map(
              item =>
                item && (
                  <iframe
                    // A new frame per version: the browser's Back must not
                    // step within the frame.
                    key={item.id}
                    ref={element => {
                      if (element) frames.current.set(item.id, element);
                      else frames.current.delete(item.id);
                    }}
                    title={
                      item === next ? 'Website is loading' : 'Website preview'
                    }
                    data-loading={item === next || undefined}
                    tabIndex={item.edit ? -1 : undefined}
                    sandbox='allow-same-origin'
                    srcDoc={item.html}
                    onLoad={event => {
                      const doc = event.currentTarget.contentDocument;
                      const linked = doc && linkedPage(doc);
                      if (linked) onNavigate(linked);
                      else if (item === next) setLoaded(item);
                    }}
                  />
                ),
            )}
          </Stage>
          {shown?.page.edit && children?.(shown)}
        </Sheet>
      </Scroller>
    </Box>
  );
}

/** A new version of the same page starts where the old one was. */
function continueFrom(old: HTMLIFrameElement, frame: HTMLIFrameElement) {
  const from = old.contentWindow;
  const to = frame.contentWindow;
  if (!from || !to) return;

  // It has come into view before: that is not to be seen again.
  for (const animation of frame.contentDocument?.getAnimations() ?? [])
    if (animation.timeline === frame.contentDocument?.timeline)
      try {
        animation.finish();
      } catch {
        // One without an end goes on.
      }

  to.scrollTo({ left: from.scrollX, top: from.scrollY, behavior: 'instant' });
}

const Box = styled.div`
  position: relative;
  flex: 1;
  min-height: 0;
  container-type: size;
`;
const Scroller = styled.div`
  position: absolute;
  inset: 0;
  overflow: hidden auto;
  overscroll-behavior: contain;
`;
const Sheet = styled.div`
  position: relative;
  min-height: 100%;
`;
const Stage = styled.div<{ $still: boolean }>`
  position: sticky;
  top: 0;
  height: 100cqh;

  iframe {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    border: 0;
    background: white;
    ${p => p.$still && 'pointer-events: none;'}
  }

  iframe[data-loading] {
    visibility: hidden;
  }
`;
