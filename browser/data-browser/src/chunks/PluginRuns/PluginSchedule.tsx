import { useCallback, useEffect, useState } from 'react';
import { styled } from 'styled-components';
import toast from 'react-hot-toast';
import { FaClock } from 'react-icons/fa6';
import { useStore } from '@tomic/react';
import { requirePluginContacts, setPluginSchedule } from './runScript';
import { Button } from '@tomic/ui/components/Button';
import { Column, Row } from '@tomic/ui/components/Row';
import { BasicSelect } from '@tomic/ui/components/forms/BasicSelect';
import { Checkbox } from '@tomic/ui/components/forms/Checkbox';
import { CodeChanged } from './CodeChanged';
import { otherError, pluginUrl, requestPlugin } from './pluginRequest';

const request = requestPlugin<ScheduleInfo | null>;

/**
 * Running a plugin when nobody is watching.
 *
 * A background run fetches but does not write — there is no one to approve at
 * 3am — so what it produces waits here until someone reviews it. That is the
 * whole reason this section shows a verdict rather than a success message.
 */

interface ScheduleInfo {
  intervalSeconds: number;
  nextRunAt: number;
  lastRunAt: number | null;
  pendingVerdict: string | null;
  lastError: string | null;
  /** Identifies the code the plugin has now. */
  codeHash: string;
  /** That is not the code that was approved, so runs wait. */
  codeChanged: boolean;
  /** `pendingVerdict` is a run that waits for an integration action. */
  waitsForAction: boolean;
  /** Present once someone has allowed background runs to write. */
  autoApply: { agent: string; grantedAt: number } | null;
}

/** Intervals worth offering. Below a minute the server refuses anyway. */
const INTERVALS: Array<{ label: string; seconds: number }> = [
  { label: 'Every 15 minutes', seconds: 15 * 60 },
  { label: 'Hourly', seconds: 60 * 60 },
  { label: 'Every 6 hours', seconds: 6 * 60 * 60 },
  { label: 'Daily', seconds: 24 * 60 * 60 },
];

export function PluginSchedule({
  plugin,
  drive,
  onReview,
  reviewedNonce,
}: {
  plugin: string;
  drive: string;
  /** Opens the review dialog with the verdict a background run produced. */
  onReview: (verdict: string) => void;
  /**
   * Bumped once a pending verdict has been applied. Clearing it here rather
   * than in the dialog keeps the dialog ignorant of schedules — and leaving it
   * would offer the same changes again, which is how something gets applied
   * twice.
   */
  reviewedNonce: number;
}): React.JSX.Element {
  const store = useStore();
  const [schedule, setSchedule] = useState<ScheduleInfo | null>();

  const endpoint = `${store.getServerUrl()}/plugin-schedule`;
  const url = pluginUrl(endpoint, drive, plugin);

  const load = useCallback(async () => {
    const result = await request(store, url);

    setSchedule(result.ok ? result.body : null);
  }, [store, url]);

  useEffect(() => {
    void load();
  }, [load]);

  const set = useCallback(
    async (intervalSeconds: number | null, approveCode?: string) => {
      const result = await attemptSchedule(
        store,
        { plugin, drive },
        intervalSeconds,
        approveCode,
      );

      if (!result.ok) toast.error(result.error);

      // Also when it was refused: the code may have changed meanwhile.
      await load();
    },
    [store, drive, plugin, load],
  );

  const setAutoApply = useCallback(
    async (enabled: boolean) => {
      const result = await attemptAutoApply(store, { drive, plugin }, enabled);

      if (!result.ok) {
        toast.error(result.error);

        return;
      }

      setSchedule(result.body);
    },
    [store, drive, plugin],
  );

  const clearPending = useCallback(async () => {
    const result = await request(store, url, {
      method: 'DELETE',
    });

    if (result.ok) setSchedule(result.body);
  }, [store, url]);

  useEffect(() => {
    if (reviewedNonce === 0) return;

    void clearPending();
  }, [reviewedNonce, clearPending]);

  const resumePending = async () => {
    const result = await request(
      store,
      `${store.getServerUrl()}/plugin-resume`,
      {
        method: 'POST',
        body: JSON.stringify({ drive, plugin }),
      },
    );

    if (!result.ok) {
      toast.error(result.error);

      return;
    }

    setSchedule(result.body);
  };

  const pending = schedule?.pendingVerdict ?? undefined;
  const failure = schedule && otherError(schedule);

  // A schedule set elsewhere — by an earlier version, or through the endpoint —
  // may not be one of the offered intervals. Showing it as "off" would be a lie,
  // and the next change to any field would silently turn it off for real.
  const current = schedule?.intervalSeconds;
  const options =
    current !== undefined && !INTERVALS.some(i => i.seconds === current)
      ? [...INTERVALS, { label: describeInterval(current), seconds: current }]
      : INTERVALS;

  return (
    <Column gap='0.5rem'>
      <SectionTitle>
        <Row gap='0.5ch' center>
          <FaClock aria-hidden />
          Schedule
        </Row>
      </SectionTitle>

      <Row gap='0.5rem' center>
        <BasicSelect
          value={schedule ? String(schedule.intervalSeconds) : ''}
          onChange={e =>
            set(e.target.value === '' ? null : Number(e.target.value))
          }
        >
          <option value=''>Only when I press Run</option>
          {options.map(interval => (
            <option key={interval.seconds} value={interval.seconds}>
              {interval.label}
            </option>
          ))}
        </BasicSelect>
        {schedule && (
          <Muted>
            {schedule.lastRunAt
              ? `Last ran ${new Date(schedule.lastRunAt).toLocaleString()}`
              : 'Has not run yet'}
          </Muted>
        )}
      </Row>

      {schedule && (
        <Checkbox.Label>
          <Checkbox
            checked={schedule.autoApply !== null}
            onChange={setAutoApply}
          />
          <Column gap='0.1rem'>
            <span>Apply background runs without asking me</span>
            <Muted>
              {schedule.autoApply
                ? `Allowed by ${schedule.autoApply.agent}. Every write is still checked against what that account may change.`
                : 'Available once you have run this app and applied its changes at least once.'}
            </Muted>
          </Column>
        </Checkbox.Label>
      )}

      {schedule?.codeChanged && (
        <CodeChanged
          codeHash={schedule.codeHash}
          onApprove={hash => set(schedule.intervalSeconds, hash)}
        >
          {schedule.waitsForAction && (
            <p>
              A run with the earlier code is waiting for an integration action.
              It cannot continue with the new code. Discard that run first.
            </p>
          )}
        </CodeChanged>
      )}
      {failure && <Failed>The last background run failed: {failure}</Failed>}

      {pending && (
        <Pending>
          <Row center justify='space-between' gap='0.5rem'>
            <Column gap='0.1rem'>
              <strong>A background run has changes waiting</strong>
              <Muted>
                Review the saved proposal and run history before continuing.
              </Muted>
            </Column>
            <Row gap='0.5rem' center>
              <Button subtle onClick={clearPending}>
                Discard
              </Button>
              {schedule?.autoApply ? (
                <Button onClick={resumePending}>Resume saved run</Button>
              ) : (
                <Button onClick={() => onReview(pending)}>Review</Button>
              )}
            </Row>
          </Row>
        </Pending>
      )}
    </Column>
  );
}

/** For an interval nobody offered, said in whatever unit reads plainly. */
function describeInterval(seconds: number): string {
  if (seconds % 86400 === 0) return `Every ${seconds / 86400} day(s)`;

  if (seconds % 3600 === 0) return `Every ${seconds / 3600} hour(s)`;

  if (seconds % 60 === 0) return `Every ${seconds / 60} minute(s)`;

  return `Every ${seconds} seconds`;
}

/**
 * Setting a schedule, shaped as a result: the React Compiler cannot compile
 * try/catch inside a component, and this is called from one.
 */
async function attemptSchedule(
  store: ReturnType<typeof useStore>,
  target: { plugin: string; drive: string },
  intervalSeconds: number | null,
  approveCode?: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await setPluginSchedule(store, target, intervalSeconds, approveCode);

    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

/** The same for automatic writes, which also approve the code. */
async function attemptAutoApply(
  store: ReturnType<typeof useStore>,
  target: { plugin: string; drive: string },
  enabled: boolean,
): ReturnType<typeof request> {
  try {
    const contacts = enabled
      ? await requirePluginContacts(store, target)
      : undefined;

    return await request(store, `${store.getServerUrl()}/plugin-auto-apply`, {
      method: 'POST',
      body: JSON.stringify({ ...target, enabled, contacts }),
    });
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

const SectionTitle = styled.h2`
  font-size: 1.1rem;
  margin: 0;
`;

const Muted = styled.span`
  color: ${p => p.theme.colors.textLight};
  font-size: 0.9rem;
`;

const Failed = styled.p`
  margin: 0;
  font-size: 0.9rem;
  color: ${p => p.theme.colors.alert};
`;

const Pending = styled.div`
  border: 1px solid ${p => p.theme.colors.bg2};
  border-radius: ${p => p.theme.radius};
  padding: 0.75rem;
`;
