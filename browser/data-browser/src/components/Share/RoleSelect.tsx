import { styled } from 'styled-components';
import { FaCaretDown } from 'react-icons/fa6';

import type { JSX } from 'react';
import { SegmentedControl } from '../SegmentedControl';

/** What an invite can grant. */
export type ShareRole = 'write' | 'read';

/** What someone with access can have. `append` (read and add) is for keys. */
export type AccessRole = ShareRole | 'append';

interface RoleSelectProps<T extends AccessRole> {
  value: T;
  onChange: (role: T | ShareRole | 'remove') => void;
  /** Adds a "Remove access" option, for people who already have access */
  allowRemove?: boolean;
  disabled?: boolean;
  'aria-label': string;
  /** Renders without a background, e.g. inside a bordered split button */
  plain?: boolean;
}

/**
 * Compact "Can write ▾" picker. A native select, so keyboard and screen reader
 * behaviour come for free and it opens as the OS sheet on phones.
 */
export function RoleSelect<T extends AccessRole>({
  value,
  onChange,
  allowRemove,
  disabled,
  plain,
  'aria-label': ariaLabel,
}: RoleSelectProps<T>): JSX.Element {
  return (
    <Wrapper $plain={plain}>
      <Select
        value={value}
        disabled={disabled}
        aria-label={ariaLabel}
        onChange={e => onChange(e.target.value as T | ShareRole | 'remove')}
      >
        <option value='write'>Can write</option>
        {value === 'append' && <option value='append'>Can add</option>}
        <option value='read'>Can read</option>
        {allowRemove && <option value='remove'>Remove access</option>}
      </Select>
      <FaCaretDown aria-hidden />
    </Wrapper>
  );
}

export function shareRoleOptions(): { value: ShareRole; label: string }[] {
  return [
    { value: 'read', label: 'Read' },
    { value: 'write', label: 'Write' },
  ];
}

/**
 * Read / Write as a single-click switch, styled like the Public switch. For
 * choosing what an invite grants, where there is no "off" and no "remove".
 */
export function RoleSwitch({
  value,
  onChange,
  disabled,
  'aria-label': ariaLabel,
}: {
  value: ShareRole;
  onChange: (role: ShareRole) => void;
  disabled?: boolean;
  'aria-label': string;
}): JSX.Element {
  return (
    <SegmentedControl
      options={shareRoleOptions()}
      value={value}
      onChange={onChange}
      disabled={disabled}
      aria-label={ariaLabel}
    />
  );
}

export function roleLabel(role: AccessRole): string {
  if (role === 'append') return 'Can add';

  return role === 'write' ? 'Can write' : 'Can read';
}

const Wrapper = styled.span<{ $plain?: boolean }>`
  position: relative;
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  border-radius: ${p => p.theme.radius};
  background-color: ${p => (p.$plain ? 'transparent' : p.theme.colors.bg1)};
  color: ${p => p.theme.colors.text};
  transition: background-color 100ms ease-in-out;

  &:hover:has(select:not(:disabled)) {
    background-color: ${p => p.theme.colors.bg2};
  }

  &:focus-within {
    outline: 2px solid ${p => p.theme.colors.main};
    outline-offset: 1px;
  }

  svg {
    position: absolute;
    right: 0.6rem;
    font-size: 0.7rem;
    pointer-events: none;
    color: ${p => p.theme.colors.textLight};
  }
`;

const Select = styled.select`
  appearance: none;
  border: none;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 0.95rem;
  cursor: pointer;
  padding: 0.4rem 1.7rem 0.4rem 0.75rem;
  outline: none;

  &:disabled {
    cursor: default;
  }

  option {
    color: initial;
  }
`;
