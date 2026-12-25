import { useRef, useState } from 'react';
import { FaPlus } from 'react-icons/fa6';
import { css, styled } from 'styled-components';
import { useLocalStorage } from '@tomic/resource-ui/hooks/useLocalStorage';
import { Button } from '@tomic/ui/components/Button';
import {
  InputStyled,
  InputWrapper,
} from '@tomic/ui/components/forms/InputStyles';
import {
  frequencies,
  type Frequency,
  type TaskScheduleDraft,
} from '@tomic/lib';
import { useToday } from '@tomic/ui/hooks/useToday';
import { dateChoices, DraftSchedule } from './TaskSchedule';

export type CreateTask = (
  title: string,
  schedule: TaskScheduleDraft,
) => Promise<boolean>;

/** Both entry points use the agent's relative preset. A specific date or a
 * repeat stays with the draft where it was picked. */
export function useQuickTaskSchedule(me: string) {
  const today = useToday();
  const [preset, setPreset] = useLocalStorage<string | undefined>(
    `quickTask.defaultDue.${me}`,
    undefined,
  );
  // Without one, the table's own default applies.
  const defaultDue = dateChoices(today).find(({ id }) => id === preset)?.date;

  return { today, defaultDue, setPreset };
}

export function QuickTask({
  me,
  placeholder,
  onClose,
  onCreate,
  routinesOnly,
  repeatFilter,
}: {
  routinesOnly?: boolean;
  repeatFilter?: Frequency;
  me: string;
  placeholder: string;
  onClose: () => void;
  onCreate: CreateTask;
}): React.JSX.Element {
  const input = useRef<HTMLInputElement>(null);
  const [title, setTitle] = useState('');
  const { today, defaultDue, setPreset } = useQuickTaskSchedule(me);
  const [picked, setPicked] = useState<TaskScheduleDraft>();
  const [saving, setSaving] = useState(false);
  const repeat = repeatFilter ?? (routinesOnly ? 'weekly' : undefined);
  const draft = picked ?? (repeat ? { repeat } : { due: defaultDue });

  return (
    <Entry
      as='form'
      data-repeat={!!draft.repeat || undefined}
      onSubmit={async event => {
        event.preventDefault();
        const name = title.trim();

        if (!name || saving) return;

        input.current?.focus();
        setSaving(true);
        const created = await onCreate(name, draft);
        setSaving(false);

        if (created && input.current) {
          setTitle('');
          setPicked(undefined);
          // A drive refresh can replace the input while saving the new row.
          // Preserve focus for the next task unless the user moved elsewhere.
          if (document.activeElement === document.body) input.current.focus();
        }
      }}
    >
      <FaPlus aria-hidden />
      <InputStyled
        ref={input}
        autoFocus
        onKeyDown={event => {
          if (
            event.key === 'Escape' &&
            !saving &&
            !event.nativeEvent.isComposing
          ) {
            event.preventDefault();
            event.stopPropagation();
            onClose();
          }
        }}
        aria-label={routinesOnly ? 'New routine' : 'New task'}
        placeholder={placeholder}
        autoComplete='off'
        enterKeyHint='done'
        value={title}
        readOnly={saving}
        onChange={event => setTitle(event.target.value)}
      />
      <Deadline inert={saving}>
        <DraftSchedule
          today={today}
          draft={draft}
          intervals={
            repeatFilter
              ? [repeatFilter]
              : routinesOnly
                ? frequencies
                : undefined
          }
          onChange={(next, preset) => {
            const remember = !!preset || next?.due === null;
            if (remember) setPreset(preset);
            setPicked(remember ? undefined : next);
            requestAnimationFrame(() => input.current?.focus());
          }}
        />
      </Deadline>
      <Button
        type='submit'
        disabled={!title.trim() || saving}
        loading={saving ? 'Add' : undefined}
      >
        Add
      </Button>
    </Entry>
  );
}

const twoLines = css`
  flex-wrap: wrap;
  > input {
    flex-basis: calc(100% - 2rem);
  }
`;

const Entry = styled(InputWrapper)`
  padding: 0.3rem 0.35rem 0.3rem 0.9rem;
  gap: 0.25rem;

  @container (max-width: 24rem) {
    ${twoLines}
  }
  &[data-repeat] {
    @container (max-width: 36rem) {
      ${twoLines}
    }
  }

  input {
    min-width: 0;
  }
  button:disabled:not([aria-busy]) {
    background: transparent;
    border-color: transparent;
    color: ${p => p.theme.colors.textLight};
    opacity: 1;
    box-shadow: none;
  }
`;

const Deadline = styled.div`
  display: flex;
  min-width: 0;
  margin-inline-start: auto;
`;
