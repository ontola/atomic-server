import { forms, useNumber, type Resource } from '@tomic/react';
import { useEffect, useId, useState, type JSX } from 'react';
import { styled } from 'styled-components';
import { FaXmark } from 'react-icons/fa6';
import Field from '@tomic/resource-ui/components/forms/Field';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import { Column, Row } from '@tomic/ui/components/Row';
import { DatePicker } from '@tomic/ui/components/forms/DatePicker';
import {
  InlineErrMessage,
  InputStyled,
  InputWrapper,
} from '@tomic/ui/components/forms/InputStyles';
import {
  formatDateTimeInput,
  parseDateTimeInput,
} from '@tomic/ui/helpers/dates/dateInput';
import { formatScheduleMoment, getFormAvailability } from './formSchedule';

/** How often the status line re-evaluates its "now". Only runs while the
 * form has a bound that can still flip on its own. */
const TICK_MS = 30_000;

interface FormScheduleSectionProps {
  resource: Resource;
}

/**
 * "Schedule" settings (Phase 7 "Scheduled publish/unpublish"): an optional
 * open/close window on top of the manual publish switch. Both bounds are
 * plain timestamps compared per request by the server
 * (`server/src/forms.rs::form_availability_at`) — there is no scheduler, so
 * a form opens and closes on time even if the server was down at that exact
 * moment.
 */
export function FormScheduleSection({
  resource,
}: FormScheduleSectionProps): JSX.Element {
  const [publishedAt] = useNumber(resource, forms.properties.formPublishedAt);
  const [openAt, setOpenAt] = useNumber(resource, forms.properties.formOpenAt, {
    commit: true,
  });
  const [closeAt, setCloseAt] = useNumber(
    resource,
    forms.properties.formCloseAt,
    { commit: true },
  );

  const now = useNow(openAt !== undefined || closeAt !== undefined);
  const availability = getFormAvailability(
    { publishedAt, openAt, closeAt },
    now,
  );
  const invertedWindow =
    openAt !== undefined && closeAt !== undefined && closeAt <= openAt;

  return (
    <Column gap='1rem'>
      <StatusLine data-testid='schedule-status'>
        <Status
          availability={availability}
          isPublished={publishedAt !== undefined}
        />
      </StatusLine>
      <MomentField
        label='Opens'
        defaultTime='00:00'
        testId='schedule-open-input'
        clearTitle='Clear open date'
        title='Before this moment visitors see a "not open yet" page'
        value={openAt}
        onChange={setOpenAt}
      />
      <MomentField
        label='Closes'
        defaultTime='23:59'
        testId='schedule-close-input'
        clearTitle='Clear close date'
        title='From this moment on visitors see a "closed" page'
        value={closeAt}
        onChange={setCloseAt}
      />
      {invertedWindow && (
        <Warning>
          This form closes before it opens, so it will never accept responses.
        </Warning>
      )}
    </Column>
  );
}

const Status: React.FC<{
  availability: ReturnType<typeof getFormAvailability>;
  isPublished: boolean;
}> = ({ availability, isPublished }) => {
  switch (availability.state) {
    case 'unpublished':
      return isPublished ? <></> : 'Publish the form to apply the schedule';
    case 'not-yet-open':
      return (
        <>
          Scheduled for{' '}
          <time dateTime={availability.opensAt.toString()}>
            {formatScheduleMoment(availability.opensAt)}
          </time>
        </>
      );
    case 'closed':
      return (
        <>
          Status: <ClosedLabel>Closed</ClosedLabel>
        </>
      );
    case 'open':
      return (
        <>
          Status: <OpenLabel>Open</OpenLabel>
        </>
      );
  }
};

interface MomentFieldProps {
  label: string;
  defaultTime: string;
  testId: string;
  /** Passed in rather than derived from `label`: a translated label does not
   * necessarily compose into a natural "Clear <label>" sentence. */
  clearTitle: string;
  title: string;
  value: number | undefined;
  onChange: (value: number | undefined) => void;
}

function MomentField({
  label,
  defaultTime,
  testId,
  clearTitle,
  title,
  value,
  onChange,
}: MomentFieldProps): JSX.Element {
  const id = useId();
  const saved = formatDateTimeInput(value);
  const [draft, setDraft] = useState<{
    source: number | undefined;
    date: string;
    time: string;
    invalid?: boolean;
  }>();

  if (draft && draft.source !== value) setDraft(undefined);

  const date = draft?.date ?? saved.slice(0, -6);
  const time = draft?.time ?? (saved.slice(-5) || defaultTime);
  const errorId = draft?.invalid ? id + '-error' : undefined;

  // Picking a day is enough. Keep the local wall clock when changing days,
  // even across a daylight-saving boundary. Reject nonexistent local times.
  function commit(day: string, clock: string) {
    const next = parseDateTimeInput(day + ' ' + clock);

    if (day.trim() && next === undefined) {
      setDraft({ source: value, date: day, time: clock, invalid: true });

      return;
    }

    setDraft(undefined);
    // An unchanged minute should retain any seconds already stored.
    if (formatDateTimeInput(next) !== saved) onChange(next);
  }

  return (
    <Field
      label={label}
      fieldId={id}
      labelAction={
        (value !== undefined || draft?.invalid) && (
          <IconButton
            type='button'
            title={clearTitle}
            onClick={() => commit('', '')}
          >
            <FaXmark />
          </IconButton>
        )
      }
    >
      <Inputs role='group' aria-label={label} gap='0.5rem' wrapItems>
        <DatePicker
          id={id}
          data-testid={testId}
          title={title}
          value={date}
          invalid={draft?.invalid}
          aria-describedby={errorId}
          onTextChange={text => setDraft({ source: value, date: text, time })}
          onPick={text => commit(text, time)}
          onBlur={() => draft && commit(date, time)}
          onKeyDown={event => {
            if (!draft || event.nativeEvent.isComposing) return;

            if (event.key === 'Enter') {
              event.preventDefault();
              commit(date, time);
            } else if (event.key === 'Escape') {
              event.stopPropagation();
              setDraft(undefined);
            }
          }}
        />
        <TimeWrapper>
          <InputStyled
            type='time'
            aria-label='Time'
            aria-describedby={errorId}
            data-testid={testId + '-time'}
            value={time}
            disabled={!date}
            onChange={event => commit(date, event.target.value)}
          />
        </TimeWrapper>
      </Inputs>
      {errorId && (
        <InlineErrMessage role='alert' id={errorId}>
          Enter a valid date and time
        </InlineErrMessage>
      )}
    </Field>
  );
}

/** A "now" that advances while the panel is open, so the status line flips
 * by itself the moment a form opens or closes. Frozen (one initial read)
 * when there is no schedule to wait on. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!active) {
      return;
    }

    const id = setInterval(() => setNow(Date.now()), TICK_MS);

    return () => clearInterval(id);
  }, [active]);

  return now;
}

const Inputs = styled(Row)`
  max-width: 22rem;
  & > :first-child {
    flex-basis: 10rem;
  }
`;

const TimeWrapper = styled(InputWrapper)`
  flex: 0 0 auto;
`;

const StatusLine = styled.p`
  margin: 0;

  & time {
    font-weight: bold;
  }
`;

const Hint = styled.p`
  margin: 0;
  font-size: 0.85rem;
  color: ${p => p.theme.colors.textLight};
`;

const Warning = styled(Hint)`
  color: ${p => p.theme.colors.alert};
`;

const ClosedLabel = styled.span`
  color: ${p => p.theme.colors.alert};
  font-weight: bold;
`;

const OpenLabel = styled.span`
  color: ${p => p.theme.colors.main};
  font-weight: bold;
`;
