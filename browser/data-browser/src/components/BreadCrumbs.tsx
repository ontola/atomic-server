import { styled } from 'styled-components';
import {
  core,
  server,
  useResource,
  useString,
  useTitle,
  type Resource,
} from '@tomic/react';
import { UNNAMED_DRIVE } from '../helpers/driveDisplayName';
import { Fragment, useLayoutEffect, useRef, type JSX } from 'react';

export type BreadCrumbsProps = {
  /** The resource whose ancestors are shown, ending in the resource itself. */
  subject: string;
  /** Called with the subject of an ancestor the user taps. Without it the
   * ancestors are plain text. */
  onNavigate?: (subject: string) => void;
};

/** What the host app knows of a resource before the page has read it: its
 * title, and the title and subject of its parent (a row tapped in a drive is
 * in that drive). The trail shows these until the store has the resource. */
export type CrumbHint = {
  title?: string;
  parent?: string;
  parentTitle?: string;
  /** The task this was opened for: its bar shows above the resource. It can be
   * the resource itself, or what the task is about (a commented document). */
  task?: string;
  /** The comment on it (`<page>#<key>`) this was opened for: the Comments
   * panel shows at it. */
  comment?: string;
  /** Opened to share it: the Share dialog shows over it. */
  share?: string;
};

const hints = new Map<string, { title?: string; parent?: string }>();

export function setCrumbHint(subject: string, hint?: CrumbHint): void {
  if (!hint) return;

  hints.set(subject, { title: hint.title, parent: hint.parent });

  if (hint.parent && hint.parentTitle) {
    hints.set(hint.parent, {
      ...hints.get(hint.parent),
      title: hint.parentTitle,
    });
  }
}

/** The drive the host app opened `subject` in, as far as it said so. */
export const hintedDrive = (subject: string) => hints.get(subject)?.parent;

/** Stops a (broken) parent cycle from rendering forever. */
const MAX_DEPTH = 16;

/**
 * The chain drive > folder > … > this resource, on one horizontally scrolling
 * line that is kept scrolled to its end, so the current resource stays visible.
 * Everything is read from the store, so it works without a network.
 */
export function BreadCrumbs({
  subject,
  onNavigate,
}: BreadCrumbsProps): JSX.Element {
  const scrollRef = useRef<HTMLElement>(null);
  const trailRef = useRef<HTMLDivElement>(null);

  // Parents load one by one, so the trail grows after the first paint.
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    const trail = trailRef.current;

    if (!scroller || !trail) return;

    const toEnd = () => {
      scroller.scrollLeft = scroller.scrollWidth;
    };

    toEnd();

    if (typeof ResizeObserver === 'undefined') return;

    const observer = new ResizeObserver(toEnd);
    observer.observe(trail);

    return () => observer.disconnect();
  }, [subject]);

  return (
    <Scroller ref={scrollRef} aria-label='Breadcrumbs'>
      <Trail ref={trailRef}>
        <Crumbs subject={subject} onNavigate={onNavigate} depth={0} current />
      </Trail>
    </Scroller>
  );
}

type CrumbsProps = BreadCrumbsProps & { depth: number; current?: boolean };

/** Renders the parents first (recursively), then this resource. */
function Crumbs({
  subject,
  onNavigate,
  depth,
  current,
}: CrumbsProps): JSX.Element | null {
  const resource = useResource(subject, { allowIncomplete: true });
  const [read] = useTitle(resource);
  const [readParent] = useString(resource, core.properties.parent);
  const told = hints.get(subject);
  // Not read yet, or not on this device: what the app said it is.
  const hint =
    resource.loading || resource.new || resource.error ? told : undefined;
  // Without a name to read, the title is the subject: an id, not a name.
  const unnamed = !resource.loading && isIdentifierTitle(read);
  const title =
    hint?.title ||
    (unnamed && !current ? told?.title || unnamedAncestor(resource) : read);
  // The drive the app opened it in is where a row was tapped. For something
  // shared with the person (#3371) that is not where it is, and what may not
  // be read has no parent to show.
  const parent =
    readParent ?? (resource.isUnauthorized() ? undefined : hint?.parent);

  const hidden = !current && (resource.error || resource.isUnauthorized());

  return (
    <Fragment>
      {parent && depth < MAX_DEPTH && !hidden && (
        <Crumbs subject={parent} onNavigate={onNavigate} depth={depth + 1} />
      )}
      {!hidden && (
        <Fragment>
          {current ? (
            <Current aria-current='page' title={title}>
              {title}
            </Current>
          ) : (
            <>
              {onNavigate ? (
                <Crumb
                  type='button'
                  onClick={() => onNavigate(subject)}
                  title={title}
                >
                  {title}
                </Crumb>
              ) : (
                <Plain>{title}</Plain>
              )}
              <Separator aria-hidden>/</Separator>
            </>
          )}
        </Fragment>
      )}
    </Fragment>
  );
}

const isIdentifierTitle = (title: string) => /^(atomic|did):/.test(title);

/** What to call an ancestor that has no name here. A drive the person may
 * read is a drive without a name. Something of which nothing could be read
 * only lent them what is under it: that is where a share comes from. Anything
 * else is their own page or folder without a title. */
function unnamedAncestor(resource: Resource): string {
  const classes = resource.getClasses();

  if (resource.error || resource.isUnauthorized() || classes.length === 0) {
    return 'Shared with me';
  }

  return classes.includes(server.classes.drive) ? UNNAMED_DRIVE : 'Untitled';
}

const Scroller = styled.nav`
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: none;
  -webkit-overflow-scrolling: touch;
  min-width: 0;

  &::-webkit-scrollbar {
    display: none;
  }
`;

const Trail = styled.div`
  display: flex;
  align-items: center;
  width: max-content;
  min-width: 100%;
  box-sizing: border-box;
  padding-inline: ${p => p.theme.size(2)};
  font-size: 13px;
  font-family: ${p => p.theme.fontFamily};
  white-space: nowrap;
`;

const Plain = styled.span`
  color: ${p => p.theme.colors.textLight};
  padding: 0.2rem 0.25rem;
`;

const Crumb = styled.button`
  all: unset;
  box-sizing: border-box;
  cursor: pointer;
  color: ${p => p.theme.colors.textLight};
  padding: 0.2rem 0.25rem;
  border-radius: ${p => p.theme.radius};
  font: inherit;

  &:active {
    background: ${p => p.theme.colors.bg2};
  }
`;

const Separator = styled.span`
  color: ${p => p.theme.colors.textLight};
  opacity: 0.6;
  padding-inline: 0.1rem;
`;

const Current = styled.span`
  color: ${p => p.theme.colors.text};
  font-weight: 600;
  padding: 0.2rem 0.25rem;
  max-width: 24ch;
  overflow: hidden;
  text-overflow: ellipsis;
`;
