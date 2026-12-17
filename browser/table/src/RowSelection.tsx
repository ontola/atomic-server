import { ghostButtonStyles } from '@tomic/ui/components/Button';
import type { ButtonHTMLAttributes, ComponentType, ReactNode } from 'react';
import { styled } from 'styled-components';
import { FaCheck, FaTrash, FaXmark } from 'react-icons/fa6';
import { tableTheme } from './theme.js';

export interface TableRowSelectCheckboxProps {
  checked: boolean;
  selectionActive: boolean;
  label: string;
  onToggle: () => void;
}
/** A button keeps the grid's first-input editor lookup intact. */
export function TableRowSelectCheckbox({
  checked,
  selectionActive,
  label,
  onToggle,
}: TableRowSelectCheckboxProps) {
  return (
    <Box
      data-row-select
      data-active={selectionActive}
      type='button'
      tabIndex={0}
      role='checkbox'
      aria-checked={checked}
      aria-label={label}
      onMouseDown={event => event.stopPropagation()}
      onClick={event => {
        event.stopPropagation();
        onToggle();
      }}
    >
      <FaCheck aria-hidden />
    </Box>
  );
}
export interface TableRowSelectionActionsProps {
  count: number;
  onDelete: () => void;
  onClear: () => void;
  Button?: ComponentType<ButtonHTMLAttributes<HTMLButtonElement>>;
  messages?: Partial<{
    label: string;
    count: ReactNode;
    delete: string;
    clear: string;
  }>;
}
/** Selection counts describe exactly the identities selected by the host. */
export function TableRowSelectionActions({
  count,
  onDelete,
  onClear,
  Button = DefaultButton,
  messages,
}: TableRowSelectionActionsProps) {
  if (count === 0) return null;
  const text = {
    label: 'Selected rows',
    count: `${count} selected`,
    delete: 'Delete selected rows',
    clear: 'Clear selection',
    ...messages,
  };

  return (
    <SelectionBar role='toolbar' aria-label={text.label}>
      <SelectionCount>{text.count}</SelectionCount>
      <Button type='button' title={text.delete} onClick={onDelete}>
        <FaTrash />
      </Button>
      <Button type='button' title={text.clear} onClick={onClear}>
        <FaXmark />
      </Button>
    </SelectionBar>
  );
}

const SelectionBar = styled.div`
  display: flex;
  align-items: center;
  gap: 0.25rem;
  padding-right: 0.5rem;
  margin-right: 0.25rem;
  border-right: 1px solid ${p => tableTheme(p.theme).colors.bg2};
`;
const SelectionCount = styled.span`
  white-space: nowrap;
  font-size: 0.9em;
  color: ${p => tableTheme(p.theme).colors.textLight};
`;
const Box = styled.button`
  display: grid;
  place-items: center;
  border: none;
  padding: 0;
  background: transparent;
  cursor: pointer;

  svg {
    box-sizing: border-box;
    width: 1rem;
    height: 1rem;
    padding: 2px;
    border: 1px solid ${p => tableTheme(p.theme).colors.textLight};
    border-radius: 3px;
    color: transparent;
  }

  &:is(:hover, :focus-visible) svg {
    border-color: ${p => tableTheme(p.theme).colors.text};
  }

  &[aria-checked='true'] svg {
    border-color: transparent;
    background: ${p => tableTheme(p.theme).colors.textLight};
    color: ${p => tableTheme(p.theme).colors.bg};
  }
`;

const DefaultButton = styled.button`
  ${ghostButtonStyles}
  justify-content: center;
  height: 1.85rem;
  width: 1.85rem;
  padding: 0;
`;
