import { useEffect, useState } from 'react';
import { FaMicrophone, FaVolumeHigh } from 'react-icons/fa6';
import { styled } from 'styled-components';
import { Column, Row } from '@tomic/ui/components/Row';
import type { MeetingAudioMode } from './meetingCapture';
import type { ListeningStatus } from './meetingListener';
import { meterInterval, type InputLevels } from './meetingLevels';

type Reading = ReturnType<InputLevels['read']>;
type Listening = Extract<ListeningStatus, { phase: 'listening' }>;

// Update just the meter row, independently of the editor and transcript.
export function MeetingMeters({
  status: { since, readLevels },
  mode,
  hasText,
}: {
  status: Listening;
  mode: MeetingAudioMode;
  hasText: boolean;
}) {
  const [reading, setReading] = useState(() => ({
    ...readLevels(since),
    seconds: 0,
  }));

  useEffect(() => {
    const timer = setInterval(() => {
      const now = Date.now();
      setReading({
        ...readLevels(now),
        seconds: Math.max(0, Math.floor((now - since) / 1000)),
      });
    }, meterInterval);

    return () => clearInterval(timer);
  }, [since, readLevels]);

  const { microphone, shared, seconds, transcribing } = reading;
  const micHint = microphone.stalled
    ? 'No microphone data. Check your audio input and restart listening.'
    : microphone.silent
      ? 'No microphone sound. Check that your microphone is on.'
      : microphone.low
        ? 'Microphone too quiet. Move closer or raise the input volume.'
        : undefined;
  const appHint = shared?.low
    ? mode === 'system'
      ? 'No app audio detected yet.'
      : 'No shared audio detected yet. Check the audio source.'
    : undefined;

  return (
    <Column gap='0.5rem'>
      <Row center gap='1rem'>
        <Clock>
          {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
        </Clock>
        <Sources>
          <Meter input={microphone} label='Microphone' />
          {shared && (
            <Meter
              input={shared}
              label={mode === 'system' ? 'All apps' : 'Shared audio'}
              output
            />
          )}
        </Sources>
      </Row>
      <Feedback role='status'>
        {micHint && <span>{micHint}</span>}
        {appHint && <span>{appHint}</span>}
        {transcribing ? (
          <span>Transcribing…</span>
        ) : !hasText && !micHint && !appHint ? (
          <span>Text appears after a pause. Keep this page open.</span>
        ) : null}
      </Feedback>
    </Column>
  );
}

function Meter({
  input,
  label,
  output,
}: {
  input: Reading;
  label: string;
  output?: boolean;
}) {
  // One SVG path for all the bars. The newest samples enter on the right.
  const path = input.history
    .map((level, index) => {
      const height = level * 0.12;

      return /* @wc-ignore */ `M${index * 5 + 2.5} ${14 - height}v${height * 2 || 0.1}`;
    })
    .join(' ');

  return (
    <Source
      role='meter'
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={input.level}
    >
      {output ? <FaVolumeHigh /> : <FaMicrophone />}
      <span>{label}</span>
      <Wave viewBox='0 0 100 28' aria-hidden='true'>
        <path
          d={path}
          fill='none'
          stroke='currentColor'
          strokeWidth='3'
          strokeLinecap='round'
        />
      </Wave>
      <Still aria-hidden='true'>
        <div style={{ width: input.level + '%' }} />
      </Still>
    </Source>
  );
}

const Clock = styled.strong`
  display: inline-flex;
  align-items: center;
  gap: 0.45rem;
  font-variant-numeric: tabular-nums;
  &::before {
    content: '';
    width: 0.5rem;
    height: 0.5rem;
    border-radius: 50%;
    background: ${p => p.theme.colors.alert};
  }
`;

const Sources = styled.div`
  display: flex;
  flex-wrap: wrap;
  gap: 0.4rem 1.25rem;
  min-width: 0;
  @container (max-width: 34rem) {
    flex-direction: column;
    flex: 1;
  }
`;

const Source = styled.div`
  display: flex;
  align-items: center;
  gap: 0.45rem;
  min-width: 0;
  font-size: 0.875rem;
  font-weight: 500;
  > svg:first-child {
    color: ${p => p.theme.colors.textLight};
    flex-shrink: 0;
    width: 1rem;
  }
  > span {
    margin-right: auto;
  }
`;

const Wave = styled.svg`
  width: 6rem;
  height: 1.7rem;
  color: ${p => p.theme.colors.main};
  @media (prefers-reduced-motion: reduce) {
    display: none;
  }
`;

const Still = styled.div`
  display: none;
  @media (prefers-reduced-motion: reduce) {
    display: block;
    width: 6rem;
    background: ${p => p.theme.colors.bg2};
    border-radius: 1rem;
    overflow: hidden;
    > div {
      height: 0.4rem;
      background: ${p => p.theme.colors.main};
    }
  }
`;

const Feedback = styled.div`
  color: ${p => p.theme.colors.textLight};
  font-size: 0.875rem;
  display: grid;
  gap: 0.3rem;
  min-height: 1.25em;
`;
