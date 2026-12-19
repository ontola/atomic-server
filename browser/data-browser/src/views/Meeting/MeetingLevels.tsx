import { useEffect, useState } from 'react';
import { styled } from 'styled-components';
import { Row } from '@tomic/ui/components/Row';
import { meterInterval, type InputLevel } from './meetingCapture';
import type { ListeningStatus } from './meetingListener';

type Listening = Extract<ListeningStatus, { phase: 'listening' }>;

/** A level dot per source, and a hint when an input seems not to work. */
export function MeetingLevels({
  status: { since, readLevels },
}: {
  status: Listening;
}) {
  const [{ microphone, shared }, setReading] = useState(() =>
    readLevels(since),
  );

  useEffect(() => {
    const timer = setInterval(
      () => setReading(readLevels(Date.now())),
      meterInterval,
    );

    return () => clearInterval(timer);
  }, [readLevels]);

  const hint = microphone.stalled
    ? 'No microphone data. Check your audio input and restart listening.'
    : microphone.silent
      ? 'No microphone sound. Check that your microphone is on.'
      : microphone.low
        ? 'Microphone too quiet. Move closer or raise the input volume.'
        : shared?.low
          ? 'No shared audio detected yet. Check the audio source.'
          : undefined;

  return (
    <Row center wrapItems gap='0.4rem 1.25rem'>
      <Level input={microphone} label='Microphone' />
      {shared && <Level input={shared} label='Shared audio' />}
      <Hint role='status'>{hint}</Hint>
    </Row>
  );
}

function Level({
  input: { level },
  label,
}: {
  input: ReturnType<InputLevel['read']>;
  label: string;
}) {
  return (
    <Source
      role='meter'
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={level}
    >
      <Dot aria-hidden='true' style={{ opacity: 0.2 + level / 125 }} />
      {label}
    </Source>
  );
}

const Source = styled.span`
  display: inline-flex;
  align-items: center;
  gap: 0.45rem;
  font-size: 0.875rem;
  font-weight: 500;
`;

const Dot = styled.span`
  width: 0.7rem;
  height: 0.7rem;
  border-radius: 50%;
  background: ${p => p.theme.colors.main};
  transition: opacity 0.1s;
`;

const Hint = styled.span`
  color: ${p => p.theme.colors.textLight};
  font-size: 0.875rem;
  &:empty {
    display: none;
  }
`;
