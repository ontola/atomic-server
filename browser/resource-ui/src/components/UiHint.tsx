import { resourceTheme } from '../theme.js';
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type PropsWithChildren,
  type RefObject,
} from 'react';
import * as RadixPopover from '@radix-ui/react-popover';
import { styled } from 'styled-components';
import { LuX } from 'react-icons/lu';
import { Popover } from '@tomic/ui/components/Popover';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import {
  dismissUiHint,
  registerUiHintTarget,
  useUiHint,
  type UiHintTarget,
} from '../hooks/uiHint.js';

interface UiHintProps {
  target: UiHintTarget;
  /** Tells apart several elements with the same target, such as two titles. */
  scope?: string;
  disabled?: boolean;
  /** A target revealed by its hint must stay mounted through the click. */
  dismissOnClick?: boolean;
}

/**
 * Wraps one element that a hint can point at (see `showUiHint`). Renders no
 * box of its own. The callout stays until it is closed (X or Escape) or the
 * element itself is used.
 */
export function UiHint({
  target,
  scope,
  disabled,
  dismissOnClick,
  children,
}: PropsWithChildren<UiHintProps>): JSX.Element {
  const wrapper = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const { text, nudge } = useUiHint(target, scope);
  const shown = text !== undefined && !disabled;

  // The element is the wrapper's child: the wrapper has no box to anchor on.
  // Read lazily, as a title swaps its element when it turns into an input.
  const [anchor] = useState(() => ({
    get current(): HTMLElement | null {
      return wrapper.current?.firstElementChild as HTMLElement | null;
    },
  }));

  // A visible target must already be registered when layout-time focus or
  // pointer interactions ask for its hint; a passive effect can lose the
  // only hover event while the newly arrived page is mounting.
  useLayoutEffect(() => {
    const el = wrapper.current?.firstElementChild as HTMLElement | null;

    if (!el || disabled) return;

    return registerUiHintTarget(target, el);
  }, [target, disabled]);

  // A short bounce toward the target, to say "this one". The content may
  // still be mounting, so wait out its entrance.
  useEffect(() => {
    if (!shown || !nudge) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

    const t = setTimeout(() => {
      const content = body.current?.parentElement;

      if (!content) return;

      // Toward the target: up for a callout below it, down when flipped.
      const top = content.dataset.side === 'top';
      const dir = top ? 6 : -6;
      const at = (n: number) => `0 ${n}px`;
      const arrow = content.querySelector('svg');
      const box = content.getBoundingClientRect();
      const tip = arrow?.getBoundingClientRect();

      // Grow from the arrow tip, so the bubble swells out of its target.
      const x = tip ? tip.left + tip.width / 2 - box.left : box.width / 2;

      content.style.transformOrigin = `${x}px ${top ? '100%' : '0'}`;

      const anim = content.animate(
        {
          scale: ['1', '1.12', '0.96', '1.05', '1'],
          translate: ['0 0', at(dir), '0 0', at(dir / 2), '0 0'],
        },
        { duration: 600, easing: 'ease-in-out' },
      );

      anim.onfinish = () => {
        content.style.transformOrigin = '';
      };
    }, 150);

    return () => clearTimeout(t);
  }, [shown, nudge]);

  return (
    <HintPopover
      open={shown}
      noLock
      noArrow
      side='bottom'
      // Not the popover's own dismissal: a new page's title takes focus on
      // arrival, which it would count as an outside interaction.
      onOpenChange={() => {}}
      // The popover keeps Escape from reaching document listeners.
      onEscapeKeyDown={dismissUiHint}
      onOpenAutoFocus={e => e.preventDefault()}
      onCloseAutoFocus={e => e.preventDefault()}
      Trigger={
        <>
          <div
            ref={wrapper}
            style={{ display: 'contents' }}
            onPointerDownCapture={
              shown && !dismissOnClick ? dismissUiHint : undefined
            }
            onClickCapture={shown && dismissOnClick ? dismissUiHint : undefined}
            onKeyDownCapture={
              shown && !dismissOnClick
                ? e => {
                    if (e.key === 'Enter' || e.key === ' ') dismissUiHint();
                  }
                : undefined
            }
          >
            {children}
          </div>
          <RadixPopover.Anchor virtualRef={anchor as RefObject<HTMLElement>} />
        </>
      }
    >
      <HintBody ref={body}>
        <HintText data-testid={`ui-hint-${target}`}>{text}</HintText>
        <IconButton
          title='Close'
          aria-label='Close'
          data-testid='ui-hint-close'
          size='0.9em'
          onClick={dismissUiHint}
        >
          <LuX />
        </IconButton>
      </HintBody>
      <RadixPopover.Arrow asChild width={20} height={10}>
        <svg
          data-testid='ui-hint-arrow'
          viewBox='0 0 30 10'
          preserveAspectRatio='none'
        >
          {/* Covers the bubble's border under the arrow's base. */}
          <rect x='2' y='-3' width='26' height='3.5' />
          <path d='M0 0 L15 10 L30 0' vectorEffect='non-scaling-stroke' />
        </svg>
      </RadixPopover.Arrow>
    </HintPopover>
  );
}

const HintPopover = styled(Popover)`
  max-width: min(16rem, calc(100vw - 2rem));
  padding: ${p => resourceTheme(p.theme).size(2)}
    ${p => resourceTheme(p.theme).size(3)};
  font-size: 1rem;
  color: ${p => resourceTheme(p.theme).colors.text};

  background-color: ${p => resourceTheme(p.theme).colors.bgBody};
  border: 1px solid ${p => resourceTheme(p.theme).colors.bg2};

  & > span > svg {
    overflow: visible;
    fill: ${p => resourceTheme(p.theme).colors.bgBody};
    stroke: none;

    path {
      stroke: ${p => resourceTheme(p.theme).colors.bg2};
      stroke-width: 1px;
    }
  }
`;

const HintBody = styled.div`
  display: flex;
  align-items: center;
  gap: ${p => resourceTheme(p.theme).size(2)};
`;

const HintText = styled.p`
  margin: 0;
  flex: 1;
  line-height: normal;
`;
