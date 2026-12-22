import { resourceTheme } from '../theme.js';
import { ReactNode, useContext, useEffect, useRef } from 'react';
import { isSafeHref } from '@tomic/react';
import { styled } from 'styled-components';
import { FaArrowUpRightFromSquare } from 'react-icons/fa6';
import { ErrorLook } from './ErrorLook.js';
import { useResourceUIHost } from '../ResourceUIHost.js';
import clsx from 'clsx';
import { ResourceLinkNavigationContext } from './ResourceLinkNavigationContext.js';
import { useIsInRTE } from '../hooks/useIsInRTE.js';
import { useCombineRefs } from '@tomic/ui/hooks/useCombineRefs';
import { useResourceContextMenu } from './ResourceContextMenu/ResourceContextMenuContext.js';

export interface AtomicLinkProps extends React.AnchorHTMLAttributes<HTMLAnchorElement> {
  children?: ReactNode;
  /** An http URL to an Atomic Data resource, opened in this app and fetched as JSON-AD */
  subject?: string;
  /** An http URL to some (external) resource, opened in a new tab and fetched as HTML */
  href?: string;
  /** A path string, e.g. /new, opened using the internal router */
  path?: string;
  untabbable?: boolean;
  /** Minimal styling applied */
  clean?: boolean;
  /** Used to extend with styled */
  className?: string;
  ref?: React.Ref<HTMLAnchorElement>;
}

/**
 * Renders a link. Either a subject or a href is required. You can wrap this
 * around other components and pass the `clean` prop to skip styling.
 */
export const AtomicLink: React.FC<React.PropsWithChildren<AtomicLinkProps>> = ({
  children,
  clean,
  subject,
  path,
  href,
  untabbable,
  className,
  ref,
  onContextMenu,
  ...props
}) => {
  const {
    links: { constructOpenURL, pathToURL },
    isRunningInTauri,
    navigateWithTransition: navigate,
  } = useResourceUIHost();
  const onResourceOpen = useContext(ResourceLinkNavigationContext);
  const innerRef = useRef<HTMLAnchorElement>(null);
  const combinedRef = useCombineRefs([ref, innerRef]);
  const isInRTE = useIsInRTE();
  const { openResourceMenu } = useResourceContextMenu();

  // An `href` is whatever a resource said it was. `javascript:` and friends
  // never reach the anchor: the link still renders, just without a target.
  const safeHref = href !== undefined && isSafeHref(href) ? href : undefined;
  const linkHref =
    safeHref || subject || (path !== undefined ? pathToURL(path) : undefined);

  const handleContextMenu = (e: React.MouseEvent<HTMLAnchorElement>) => {
    // Right-clicking a resource link opens the resource context menu (the same
    // actions as the navbar "More" menu) at the cursor. Only for atomic
    // subjects — external `href` / `path` links keep the native menu.
    if (subject) {
      openResourceMenu(subject, e);
    }

    onContextMenu?.(e);
  };

  useEffect(() => {
    if (!isInRTE || !linkHref) return;

    // Hide the href from Tiptap's open-in-new-tab handler, except when printing.
    const handleBeforePrint = () => {
      innerRef.current?.setAttribute('href', linkHref);
    };

    const handleAfterPrint = () => {
      innerRef.current?.removeAttribute('href');
    };

    window.addEventListener('beforeprint', handleBeforePrint);
    window.addEventListener('afterprint', handleAfterPrint);

    return () => {
      window.removeEventListener('beforeprint', handleBeforePrint);
      window.removeEventListener('afterprint', handleAfterPrint);
    };
  }, [linkHref, isInRTE]);

  if (subject === undefined && href === undefined && path === undefined) {
    return (
      <ErrorLook>
        No `subject`, `path` or `href` passed to this AtomicLink.
      </ErrorLook>
    );
  }

  let target: string | undefined;
  let targetHref: string | undefined;

  if (subject) {
    try {
      target = constructOpenURL(subject);
      targetHref = new URL(target, window.location.href).href;
    } catch {
      return <span>{subject}</span>;
    }
  }

  const isOnCurrentPage =
    targetHref !== undefined && targetHref === window.location.href;
  const inactive = isOnCurrentPage && !onResourceOpen && !props.onClick;

  const handleClick = async (e: React.MouseEvent<HTMLAnchorElement>) => {
    // Keep modified clicks native, including links inside overlays.
    if (
      href ||
      e.button !== 0 ||
      e.ctrlKey ||
      e.metaKey ||
      e.shiftKey ||
      e.altKey
    ) {
      return;
    }

    e.preventDefault();

    if (path) {
      navigate(path);
    } else if (target !== undefined) {
      // A persistent sidebar link can outlive a change of location.
      if (targetHref !== window.location.href) await navigate(target);
      onResourceOpen?.();
    }
  };

  return (
    <LinkView
      clean={clean}
      className={clsx(className, { 'atomic-link_external': href && !clean })}
      about={subject}
      onClick={handleClick}
      onContextMenu={handleContextMenu}
      href={isInRTE ? undefined : linkHref}
      aria-current={isOnCurrentPage ? 'page' : undefined}
      tabIndex={inactive || untabbable ? -1 : 0}
      // Tauri always opens `_blank` in new tab, and ignores preventDefault() for some reason.
      // https://github.com/tauri-apps/tauri/issues/1657
      target={isRunningInTauri() && !href ? '' : '_blank'}
      {...props}
      ref={combinedRef}
    >
      {children}
      {href && !clean && (
        <>
          {' '}
          <FaArrowUpRightFromSquare size='0.8em' />
        </>
      )}
    </LinkView>
  );
};

AtomicLink.displayName = 'AtomicLink';

type LinkViewProps = {
  /** Minimal styling applied */
  clean?: boolean;
};

/** Look clickable, should be used for opening things only - not interactions. */
export const LinkView = styled.a<LinkViewProps>`
  color: ${props =>
    props['aria-current'] === 'page'
      ? resourceTheme(props.theme).colors.text
      : resourceTheme(props.theme).colors.main};
  text-decoration: none;
  cursor: pointer;

  &:hover {
    color: ${props => resourceTheme(props.theme).colors.mainLight};
    text-decoration: ${p => (p.clean ? 'none' : 'underline')};
  }
  &:active {
    color: ${props => resourceTheme(props.theme).colors.mainDark};
  }

  &.atomic-link_external {
    align-items: center;
    gap: 0.6ch;
  }
`;
