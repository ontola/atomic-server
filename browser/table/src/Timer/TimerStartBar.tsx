import { useState } from 'react';
import { styled } from 'styled-components';
import { FaPlay } from 'react-icons/fa6';
import { Button } from '@tomic/ui/components/Button';
import { Checkbox } from '@tomic/ui/components/forms/Checkbox';
import { InputStyled } from '@tomic/ui/components/forms/InputStyles';
import { tableTheme } from '../theme.js';

export function TimerStartBar({
  exclusive,
  setExclusive,
  onStart,
  pending = false,
}: {
  exclusive: boolean;
  setExclusive(exclusive: boolean): void;
  onStart(name: string): void;
  pending?: boolean;
}) {
  const [name, setName] = useState('');

  const handleStart = () => {
    if (pending) return;
    onStart(name.trim() || 'Untitled entry');
    setName('');
  };

  return (
    <Bar>
      <NameInput
        placeholder='What are you working on?'
        data-testid='timer-new-input'
        value={name}
        onChange={e => setName(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
            e.preventDefault();
            handleStart();
          }
        }}
      />
      <Button
        data-testid='timer-start-new'
        onClick={handleStart}
        disabled={pending}
      >
        <FaPlay /> <span>Start</span>
      </Button>
      <Toggle title='Stop the running entry when another starts'>
        <Checkbox
          checked={exclusive}
          disabled={pending}
          onChange={setExclusive}
          data-testid='timer-exclusive'
        />
        <span>One at a time</span>
      </Toggle>
    </Bar>
  );
}

const Bar = styled.div`
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding-block: 0.5rem;
  flex-wrap: wrap;
`;

const NameInput = styled(InputStyled)`
  flex: 1;
  min-width: 12rem;
  border: 1px solid ${p => tableTheme(p.theme).colors.bg2};
  border-radius: ${p => tableTheme(p.theme).radius};
  background-color: ${p => tableTheme(p.theme).colors.bg};
  padding-inline: 0.6rem;
`;

const Toggle = styled.label`
  display: flex;
  align-items: center;
  gap: 0.4rem;
  color: ${p => tableTheme(p.theme).colors.textLight};
  font-size: 0.85em;
  white-space: nowrap;
  cursor: pointer;
`;
