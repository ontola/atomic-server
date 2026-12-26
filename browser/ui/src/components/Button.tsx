import { uiTheme } from '../theme.js';
import { forwardRef, PropsWithChildren, type JSX } from 'react';
import { styled, css } from 'styled-components';
import { transition } from '../helpers/transition.js';
import { Spinner } from './Spinner.js';

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  /** Description of the button, required if the button only has an icon */
  name?: string;
  /** Renders the button less clicky */
  subtle?: boolean;
  alert?: boolean;
  /** If it's just an icon */
  icon?: boolean;
  /** Minimal styling */
  clean?: boolean;
  /** Ghost pill: transparent until hover, icon+label secondary action (e.g. "Add cover", "Edit"). */
  ghost?: boolean;
  /** Shows loading text + a spinner */
  loading?: string;
  /** Add a bottom margin */
  gutter?: boolean;
  onClick?: (e: React.MouseEvent) => unknown;
  className?: string;
  as?: keyof HTMLElementTagNameMap;
}

interface ButtonPropsStyled {
  $gutter?: boolean;
}

const getButtonComp = ({ clean, icon, subtle, alert, ghost }: ButtonProps) => {
  let Comp = ButtonDefault;

  if (subtle) {
    Comp = ButtonSubtle;
  }

  if (alert) {
    Comp = ButtonAlert;
  }

  if (icon) {
    Comp = ButtonIcon;
  }

  if (ghost) {
    Comp = ButtonGhost;
  }

  if (clean) {
    Comp = ButtonClean;
  }

  return Comp;
};

export const Button = forwardRef<
  HTMLButtonElement,
  PropsWithChildren<ButtonProps>
>(({ children, loading, ...props }, ref): JSX.Element => {
  // Styling-only flags: consumed here to pick a variant / the $gutter
  // transient prop, then dropped so they never reach the DOM button element.
  const {
    icon: _icon,
    subtle: _subtle,
    alert: _alert,
    clean: _clean,
    ghost: _ghost,
    gutter,
    ...buttonProps
  } = props;

  const Comp = getButtonComp(props);

  return (
    <Comp
      type='button'
      {...buttonProps}
      $gutter={gutter}
      aria-busy={loading ? true : undefined}
      ref={ref}
    >
      {loading ? (
        <>
          {/* Sized to the label so the button keeps its height, and coloured
              from the button's own text so it reads on every variant. The
              label stays rendered: it says what is being waited on, and it
              keeps the button's accessible name. */}
          <Spinner size='1em' inheritColor />
          {loading}
        </>
      ) : (
        children
      )}
    </Comp>
  );
});

Button.displayName = 'Button';

/** Extremly minimal set of button properties */
export const ButtonClean = styled.button<ButtonPropsStyled>`
  cursor: pointer;
  border: none;
  font-size: inherit;
  padding: 0;
  color: inherit;
  margin: 0;
  appearance: none;
  background-color: initial;
  -webkit-tap-highlight-color: transparent; /* Remove the tap / click effect on touch devices */
  user-select: none;
`;

/** Base button style. You're likely to want to use ButtonMargin in most places */
export const ButtonBase = styled(ButtonClean)<ButtonPropsStyled>`
  /* A floor, not a fixed height: a label that wraps needs room for the extra
     line. With a fixed height the second line was simply clipped. Variants
     that set their own exact size (ButtonIcon) opt out with min-height: 0. */
  min-height: 2rem;
  display: flex;
  align-items: center;
  gap: 1ch;
  justify-content: center;
  background-color: ${props => uiTheme(props.theme).colors.main};
  color: ${props => uiTheme(props.theme).colors.bg};
  /* Long labels used to run off the side of narrow (phone) screens rather
     than wrap. The anywhere value covers the unbreakable cases too: a
     recovery code or a URL in a label has no space to break at. */
  white-space: normal;
  overflow-wrap: anywhere;
  text-align: center;
  margin-bottom: ${p => (p.$gutter ? `${uiTheme(p.theme).margin}rem` : '')};
  ${transition(
    'background-color',
    'box-shadow',
    'transform',
    'color',
    'border-color',
    'opacity',
  )};

  // Prevent sticky hover buttons on touch devices
  @media (hover: hover) and (pointer: fine) {
    &:hover:not([disabled]),
    &:focus-visible:not([disabled]) {
      border-color: ${props => uiTheme(props.theme).colors.main};
      outline: 0;
    }
  }

  &:active:not([disabled]) {
    transition: all 0s;
    /* background-color: ${props => uiTheme(props.theme).colors.mainDark}; */
    /* color: ${props => uiTheme(props.theme).colors.bg}; */
  }

  &:disabled {
    cursor: default;
    display: auto;
    opacity: 0.5;
  }
`;

interface ButtonBarProps {
  leftPadding?: boolean;
  rightPadding?: boolean;
  selected?: boolean;
}

/** Button inside the navigation bar */
export const ButtonBar = styled(ButtonClean)<ButtonBarProps>`
  padding-right: 0.5rem;
  padding-left: 0.5rem;
  color: ${p => uiTheme(p.theme).colors.main};
  background-color: ${p =>
    p.selected ? uiTheme(p.theme).colors.bg2 : uiTheme(p.theme).colors.bg};
  height: 100%;
  display: flex;
  align-items: center;

  &:hover:not([disabled]),
  /* &:active:not([disabled]), */
  &:focus-visible:not([disabled]) {
    background-color: ${p => uiTheme(p.theme).colors.bg1};
  }

  &:active:not([disabled]) {
    background-color: ${p => uiTheme(p.theme).colors.bg2};
  }

  padding-left: ${p => (p.leftPadding ? '1.2rem' : '')};
  padding-right: ${p => (p.rightPadding ? '1rem' : '')};
`;

/** Button with some optional margins around it */
export const ButtonDefault = styled(ButtonBase)<ButtonPropsStyled>`
  --button-bg-color: ${p => uiTheme(p.theme).colors.main};
  --button-bg-color-hover: ${p => uiTheme(p.theme).colors.mainLight};
  --button-border-color: ${p => uiTheme(p.theme).colors.main};
  --button-border-color-hover: ${p => uiTheme(p.theme).colors.mainLight};
  --button-text-color: ${p => uiTheme(p.theme).colors.bg};
  --button-text-color-hover: ${p => uiTheme(p.theme).colors.bg};

  border-radius: ${p => uiTheme(p.theme).radius};
  padding-block: 0.4rem;
  padding-inline: ${p => uiTheme(p.theme).margin}rem;
  display: inline-flex;
  background-color: var(--button-bg-color);
  color: var(--button-text-color);
  border: solid 1px var(--button-border-color);

  /* Rendered with as='a', a link is as tall as the button next to it. */
  &:where(a) {
    line-height: 1.15;
    text-decoration: none;
  }

  &:focus-visible:not([disabled]),
  &:hover:not([disabled]) {
    box-shadow: ${p => uiTheme(p.theme).boxShadowButton};
    background-color: var(--button-bg-color-hover);
    color: var(--button-text-color-hover);
    border-color: var(--button-border-color-hover);
  }

  &:active:not([disabled]) {
    box-shadow: inset ${p => uiTheme(p.theme).boxShadowIntense};
  }
`;

export const ButtonSubtle = styled(ButtonDefault)`
  --button-bg-color: ${p => uiTheme(p.theme).colors.bg};
  --button-bg-color-hover: ${p => uiTheme(p.theme).colors.bg};
  --button-border-color: ${p => uiTheme(p.theme).colors.bg2};
  --button-border-color-hover: ${p => uiTheme(p.theme).colors.main};
  --button-text-color: ${p => uiTheme(p.theme).colors.textLight};
  --button-text-color-hover: ${p => uiTheme(p.theme).colors.main};
`;

export const ButtonAlert = styled(ButtonDefault)`
  --button-bg-color: ${p => uiTheme(p.theme).colors.alert};
  --button-bg-color-hover: ${p => uiTheme(p.theme).colors.alertLight};
  --button-border-color: ${p => uiTheme(p.theme).colors.alert};
  --button-border-color-hover: ${p => uiTheme(p.theme).colors.alertLight};
`;

/**
 * Ghost pill: transparent until hover, then a soft background — for
 * secondary icon+label actions (e.g. "Add cover", "Edit") that shouldn't
 * compete visually with primary buttons. Exported as a standalone css block
 * (not just the styled component below) so call sites that can't literally
 * render `<Button>` — e.g. a Radix `Popover.Trigger`, which must stay a
 * real Radix component — can still apply the identical style.
 */
export const ghostButtonStyles = css`
  display: inline-flex;
  align-items: center;
  gap: 0.5ch;
  border: none;
  background-color: transparent;
  padding: 0.3rem 0.5rem;
  border-radius: ${p => uiTheme(p.theme).radius};
  color: ${p => uiTheme(p.theme).colors.textLight};
  font-size: 0.9rem;
  cursor: pointer;
  ${transition('background-color', 'color')};

  &:hover:not([disabled]),
  &:focus-visible:not([disabled]) {
    background-color: ${p => uiTheme(p.theme).colors.bg1};
    color: ${p => uiTheme(p.theme).colors.text};
  }

  &:disabled {
    cursor: default;
    opacity: 0.5;
  }
`;

export const ButtonGhost = styled(ButtonClean)<ButtonPropsStyled>`
  ${ghostButtonStyles}
`;

/** Button that only shows an icon */
export const ButtonIcon = styled(ButtonDefault)`
  box-shadow: none;
  border-color: transparent;
  border-radius: 999px;
  font-size: 0.8rem;
  width: 1.3rem;
  height: 1.3rem;
  /* This variant is exactly sized and holds no text, so the base's wrapping
     floor would only inflate it. */
  min-height: 0;
  display: inline-flex;
  margin: 0;
  padding: 0;

  &:active:not([disabled]) {
    box-shadow: ${props => uiTheme(props.theme).boxShadowIntense};
  }

  &:active:not([disabled]) {
    box-shadow: inset ${props => uiTheme(props.theme).boxShadowIntense};
  }
`;

/** A button inside an input field */
export const ButtonInput = styled(ButtonBase)`
  padding: 0 0.5rem;
  background-color: ${props => uiTheme(props.theme).colors.bg};
  color: ${props => uiTheme(props.theme).colors.textLight};
  flex: 0;
  height: auto;
  /* Sized by the field it sits in, which can be shorter than the base floor. */
  min-height: 0;
  border-left: solid 1px ${props => uiTheme(props.theme).colors.bg2};
  border-radius: 0;

  /** Prevent sticky hover buttons on touch devices */
  @media (hover: hover) and (pointer: fine) {
    &:hover:not([disabled]),
    &:active:not([disabled]),
    &:focus-visible:not([disabled]) {
      color: ${props => uiTheme(props.theme).colors.main};
      background-color: ${props => uiTheme(props.theme).colors.bg1};
    }
  }

  &:last-child {
    border-radius: ${props => uiTheme(props.theme).radius};
    border-top-left-radius: 0;
    border-bottom-left-radius: 0;
  }
`;
