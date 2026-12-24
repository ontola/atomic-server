import { uiTheme } from '../../theme.js';
import { css, styled } from 'styled-components';

import type { FC, JSX, LabelHTMLAttributes } from 'react';
import { transition } from '../../helpers/transition.js';

interface CheckboxProps extends Omit<
  React.InputHTMLAttributes<HTMLInputElement>,
  'type' | 'onChange'
> {
  checked?: boolean;
  /** Highlighted, for keyboard navigation through a list. */
  selected?: boolean;
  /** Completes a task: round and green instead of square and blue. */
  task?: boolean;
  onChange: (value: boolean) => void;
}

export function Checkbox({
  checked,
  selected,
  task = false,
  onChange,
  ...props
}: CheckboxProps): JSX.Element {
  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    onChange(e.target.checked);
  };

  return (
    <InputCheckBox
      $task={task}
      data-selected={selected}
      type='checkbox'
      checked={checked}
      onChange={handleChange}
      {...props}
    />
  );
}

const tint = 'color-mix(in srgb, var(--checkbox-color) 20%, transparent)';

/**
 * The one checkbox drawing: 18px, with the check on an 18-unit grid that the
 * Flutter app and the watch share. Use `Checkbox`; this is for a checkbox it
 * can't render, such as an editor's own input or a `role='checkbox'` button.
 */
export const checkboxStyles = (task = false) => css`
  --checkbox-color: ${p => {
    const { main, success } = uiTheme(p.theme).colors;

    return task ? (success ?? main) : main;
  }};

  appearance: none;
  position: relative;
  box-sizing: border-box;
  flex-shrink: 0;
  width: 18px;
  height: 18px;
  margin: 0;
  padding: 0;
  border: none;
  border-radius: ${task ? '50%' : '4px'};
  background-color: transparent;
  /* Browsers round a 1.5px border down to 1px, but not a shadow. */
  box-shadow: inset 0 0 0 1.5px ${p => uiTheme(p.theme).colors.textLight};
  forced-color-adjust: none;
  cursor: pointer;
  ${transition('background-color')}

  &:is(:checked, [aria-checked='true']) {
    box-shadow: none;
    background-color: var(--checkbox-color);

    &::before {
      content: '';
      position: absolute;
      inset: 0;
      background-color: ${p => uiTheme(p.theme).colors.bg};
      clip-path: polygon(
        18.93% 41.07%,
        11.07% 48.93%,
        40% 77.86%,
        88.93% 28.93%,
        81.07% 21.07%,
        40% 62.14%
      );
    }
  }

  &:not(:checked, [aria-checked='true'], :disabled) {
    &:active,
    &[data-selected='true'] {
      background-color: ${tint};
    }

    @media (hover: hover) {
      &:hover {
        background-color: ${tint};
      }
    }
  }

  &:focus-visible {
    outline: 2px solid ${p => uiTheme(p.theme).colors.main};
    outline-offset: 2px;
  }

  &:disabled {
    opacity: 0.5;
    cursor: default;
  }
`;

const InputCheckBox = styled.input<{ $task: boolean }>`
  ${p => checkboxStyles(p.$task)}
`;

export const CheckboxLabel: FC<LabelHTMLAttributes<HTMLLabelElement>> =
  styled.label`
    display: flex;
    align-items: center;
    gap: 0.5rem;
    cursor: pointer;
    justify-content: flex-start;
    user-select: none;
  `;

Checkbox.Label = CheckboxLabel;
