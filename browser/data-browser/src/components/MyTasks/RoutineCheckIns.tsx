import { useId, useRef, useState } from 'react';
import { LuNotebookPen, LuCheck, LuUndo2, LuClock3 } from 'react-icons/lu';
import { styled } from 'styled-components';
import {
  canonicalizeScheme,
  localDateKey,
  routineProgress,
  validGoal,
  type RoutinePlan,
  type RoutineState,
  type RoutineEntry,
  type RoutineAction,
  type RoutineGoal,
} from '@tomic/lib';
import {
  taskSchema,
  useArray,
  useResource,
  useStore,
  useTitle,
  type Resource,
} from '@tomic/react';
import { Column, Row } from '@tomic/ui/components/Row';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import { Button } from '@tomic/ui/components/Button';
import { Input } from '@tomic/ui/components/forms/InputStyles';
import { BasicSelect } from '@tomic/ui/components/forms/BasicSelect';
import { Dialog, useDialog, type InternalDialogProps } from '../Dialog';
import { useTaskProgress } from '@tomic/resource-ui/hooks/useTaskDone';
import { TaskAction } from './TaskSchedule';
import { saveRoutineEdit } from '../../helpers/tasks/done';
import { TaskParentError } from '../../helpers/tasks/workflow';
import { historyPeriods, frequencyLabel } from '../../helpers/tasks/routines';

type Props = {
  resource: Resource;
  me: string;
  title: string;
  today: string;
  canWrite: boolean;
  showLabel?: boolean;
};

export function RoutineCheckIns(props: Props) {
  const { resource, me, title } = props;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [dialogProps, show, , visible] = useDialog({ triggerRef });
  const { state, progress } = useTaskProgress(resource);
  if (!state) return null;
  const plan = state.plan;
  if (!plan && !state.events.length) return null;
  const counts = plan && progress && (plan.unit || plan.target !== 1);

  return (
    <>
      <TaskAction
        ref={triggerRef}
        type='button'
        title='Check-ins and goal'
        aria-haspopup='dialog'
        aria-label={`Check-ins for ${title}`}
        data-check-ins={counts ? 'count' : 'none'}
        onClick={show}
      >
        <LuNotebookPen aria-hidden />
        {props.showLabel ? (
          'Check-ins'
        ) : counts ? (
          <Compact>
            {progress.amount}/{plan.target} {plan.unit}
          </Compact>
        ) : null}
      </TaskAction>
      {visible && (
        <CheckInDialog
          key={resource.subject + me}
          {...props}
          state={state}
          dialogProps={dialogProps}
        />
      )}
    </>
  );
}

type Save = (
  action: RoutineAction | { kind: 'goal'; goal: RoutineGoal },
) => Promise<boolean>;

function CheckInDialog({
  resource,
  me,
  title,
  today,
  canWrite,
  state,
  dialogProps,
}: Props & { state: RoutineState; dialogProps: InternalDialogProps }) {
  const store = useStore();
  const id = useId();
  const [assignees] = useArray(resource, taskSchema.properties.assignees);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [person, setPerson] = useState(canonicalizeScheme(me));
  const [limit, setLimit] = useState(7);
  const { plan, entries } = state;
  const people = Array.from(
    new Set(
      [me, ...assignees, ...entries.map(e => e.agent)]
        .filter(Boolean)
        .map(agent => canonicalizeScheme(agent)),
    ),
  );
  const canLog =
    plan && canWrite && (!plan.personal || person === canonicalizeScheme(me));
  const periods = historyPeriods(state, today, person, limit + 1);
  const current = plan && routineProgress(entries, plan, today, person);

  const save: Save = async action => {
    if (!plan || saving || !canWrite) return false;
    setSaving(true);
    setError('');

    try {
      await saveRoutineEdit(resource, store, action, plan.id);

      if (action.kind === 'goal') {
        setEditing(false);
        setPerson(canonicalizeScheme(me));
      }

      setSaving(false);

      return true;
    } catch (err) {
      if (err instanceof TaskParentError) {
        setError(err.message);
      } else {
        setError('Could not save your changes. Please try again.');
        store.notifyError(err as Error);
      }

      setSaving(false);

      return false;
    }
  };

  return (
    <Dialog {...dialogProps} width='30rem' labelledBy={id}>
      <Dialog.Title>
        <h2 id={id}>Check-ins</h2>
      </Dialog.Title>
      <Dialog.Content>
        <Body gap='1rem'>
          <Column gap='0.25rem'>
            <strong>{title}</strong>
            {plan && current ? (
              <Row align='center' justify='space-between' wrapItems>
                <small>
                  {frequencyLabel(plan.rule, plan.from)} ·{' '}
                  {plan.personal ? 'Each person' : 'Shared'}
                  {!plan.from && (
                    <>
                      {' '}
                      · {current.amount} / {plan.target} {plan.unit}
                    </>
                  )}
                </small>
                {canWrite && !editing && (
                  <Button type='button' clean onClick={() => setEditing(true)}>
                    Edit goal
                  </Button>
                )}
              </Row>
            ) : (
              <small>No longer repeating</small>
            )}
          </Column>
          {error && <span role='alert'>{error}</span>}
          {editing && canWrite && plan ? (
            <GoalEditor
              key={plan.id}
              plan={plan}
              saving={saving}
              save={save}
              cancel={() => setEditing(false)}
            />
          ) : (
            <>
              {people.length > 1 &&
                state.events.some(e => e.kind === 'plan' && e.personal) && (
                  <Column as='label' gap='0.25rem'>
                    <small>Individual progress</small>
                    <BasicSelect
                      value={person}
                      onChange={e => setPerson(e.target.value)}
                    >
                      {people.map(agent => (
                        <Person key={agent} agent={agent} option />
                      ))}
                    </BasicSelect>
                  </Column>
                )}
              {canLog && plan && (
                <LogEntry
                  key={plan.id}
                  plan={plan}
                  today={today}
                  person={person}
                  entries={entries}
                  saving={saving}
                  save={save}
                />
              )}
              <Column gap='0.25rem' as='section' aria-label='History'>
                <strong>History</strong>
                {periods.length === 0 && <small>No check-ins yet</small>}
                {periods.slice(0, limit).map(period => (
                  <HistoryRow
                    key={period.id}
                    period={period}
                    saving={saving}
                    undo={
                      canWrite &&
                      plan &&
                      (period.plan.id === plan.id ||
                        (plan.from &&
                          (period.plan.personal || !plan.personal))) &&
                      (!plan.personal || person === canonicalizeScheme(me))
                        ? save
                        : undefined
                    }
                  />
                ))}
                {periods.length > limit && (
                  <Button
                    type='button'
                    subtle
                    onClick={() => setLimit(limit + 14)}
                  >
                    Show more
                  </Button>
                )}
              </Column>
              <small>
                Anyone who can read this task can see its check-ins.
              </small>
            </>
          )}
        </Body>
      </Dialog.Content>
    </Dialog>
  );
}

type Controls = { plan: RoutinePlan; saving: boolean; save: Save };

function GoalEditor({
  plan,
  saving,
  save,
  cancel,
}: Controls & { cancel: () => void }) {
  const [target, setTarget] = useState(String(plan.target));
  const [unit, setUnit] = useState(plan.unit);
  const [personal, setPersonal] = useState(plan.personal);
  const goal = { target: Number(target), unit: unit.trim(), personal };

  return (
    <form
      onSubmit={e => {
        e.preventDefault();
        void save({ kind: 'goal', goal });
      }}
    >
      <Column gap='0.85rem'>
        <Column as='label' gap='0.25rem'>
          Count progress
          <BasicSelect
            value={personal ? 'each' : 'shared'}
            onChange={e => setPersonal(e.target.value === 'each')}
          >
            <option value='shared'>Together</option>
            <option value='each'>Separately for each person</option>
          </BasicSelect>
        </Column>
        {!plan.from && (
          <>
            <Row>
              <Column as='label' gap='0.25rem'>
                Target
                <Input
                  type='number'
                  required
                  step={goal.unit ? 'any' : 1}
                  min='0'
                  inputMode='decimal'
                  value={target}
                  onChange={e => setTarget(e.target.value)}
                />
              </Column>
              <Column as='label' gap='0.25rem'>
                Unit (optional)
                <Input
                  maxLength={24}
                  placeholder='L, km'
                  value={unit}
                  onChange={e => setUnit(e.target.value)}
                />
              </Column>
            </Row>
            <small>
              Leave the unit empty to count one per check-in. Changing the goal
              starts a new period and keeps past entries.
            </small>
          </>
        )}
        <small>Anyone who can read this task can see its check-ins.</small>
        <Row justify='flex-end'>
          <Button type='button' subtle disabled={saving} onClick={cancel}>
            Cancel
          </Button>
          <Button type='submit' disabled={saving || !validGoal(goal)}>
            Save goal
          </Button>
        </Row>
      </Column>
    </form>
  );
}

function localTime(date: Date) {
  return localDateKey(date) + 'T' + date.toTimeString().slice(0, 5);
}

function LogEntry({
  plan,
  entries,
  person,
  today,
  saving,
  save,
}: Controls & { entries: RoutineEntry[]; person: string; today: string }) {
  const [when, setWhen] = useState<string>();
  const [value, setValue] = useState('');
  const at = when !== undefined ? new Date(when).getTime() : undefined;
  const since = plan.from ? '' : localDateKey(new Date(plan.at));
  const day = when ? when.slice(0, 10) : today;
  const progress = routineProgress(
    entries,
    plan,
    plan.from ? today : day,
    person,
  );
  // Doing it early is fine: the interval starts again from then.
  const done = !plan.from && progress.done;
  const amount = plan.unit ? Number(value) : 1;
  const disabled = saving || done || day < since || day > today || when === '';

  async function submit(action: RoutineAction) {
    if (await save(action)) {
      setWhen(undefined);
      setValue('');
    }
  }

  return (
    <Column gap='0.5rem'>
      {(!done || since < today) && (
        <Row align='center' wrapItems>
          <Button
            type='button'
            clean
            onClick={() =>
              setWhen(when === undefined ? localTime(new Date()) : undefined)
            }
          >
            <LuClock3 aria-hidden style={{ marginRight: '0.4rem' }} />
            {when === undefined ? 'Log an earlier time' : 'Use current time'}
          </Button>
          {when !== undefined && (
            <Input
              type='datetime-local'
              aria-label='When'
              min={since ? since + 'T00:00' : undefined}
              max={today + 'T23:59'}
              value={when}
              onChange={e => setWhen(e.target.value)}
            />
          )}
        </Row>
      )}
      {!done && (
        <>
          {plan.unit && (
            <Column as='label' gap='0.25rem'>
              <small>Amount ({plan.unit})</small>
              <Input
                type='number'
                inputMode='decimal'
                min='0'
                step='any'
                value={value}
                onChange={e => setValue(e.target.value)}
              />
            </Column>
          )}
          <Row gap='0.5rem' wrapItems>
            <Button
              type='button'
              disabled={disabled || !(amount > 0) || !Number.isFinite(amount)}
              onClick={() => submit({ kind: 'check', at, amount, again: true })}
            >
              <LuCheck aria-hidden />
              Check in
            </Button>
            {!progress.done && !progress.skipped && (
              <Button
                type='button'
                subtle
                disabled={disabled}
                onClick={() => submit({ kind: 'skip', at, again: true })}
              >
                {plan.personal ? 'Skip' : 'Skip for all'}
              </Button>
            )}
          </Row>
        </>
      )}
    </Column>
  );
}

function Person({
  agent,
  option = false,
}: {
  agent: string;
  option?: boolean;
}) {
  const [name] = useTitle(useResource(agent));

  return option ? (
    <option value={agent}>{name || agent}</option>
  ) : (
    <span>{name || agent}</span>
  );
}

function periodLabel(start: string, end: string) {
  const format = new Intl.DateTimeFormat(undefined, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });

  return format.formatRange(
    new Date(start + 'T12:00:00'),
    new Date(end + 'T12:00:00'),
  );
}

function stamp(ms: number) {
  return new Date(ms).toLocaleString(undefined, {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function HistoryRow({
  period,
  saving,
  undo,
}: {
  period: ReturnType<typeof historyPeriods>[number];
  saving: boolean;
  undo?: Save;
}) {
  const { plan, items, start, end, after, amount, done, skipped, current } =
    period;
  const status = done
    ? 'Completed'
    : skipped
      ? 'Skipped'
      : current
        ? 'Not done yet'
        : items.length
          ? 'Partial'
          : 'No check-in';

  return (
    <Period gap='0.15rem'>
      <Row align='center' justify='space-between' wrapItems gap='0.25rem'>
        <span>
          <strong>{periodLabel(start, end)}</strong>
          {after ? <Interval days={after} /> : null}
        </span>
        <Outcome $done={done}>{status}</Outcome>
      </Row>
      {(plan.target !== 1 || plan.unit) && (
        <small>
          {amount} / {plan.target} {plan.unit} ·{' '}
          {plan.personal ? 'Each person' : 'Shared'}
        </small>
      )}
      {items.map(item => (
        <Row key={item.id} align='center' justify='space-between'>
          <Column gap='0.15rem'>
            <Row gap='0.4rem' align='baseline' wrapItems>
              {item.agent ? <Person agent={item.agent} /> : 'Unknown person'}
              {item.kind === 'skip' && items.length > 1 && (
                <span>· Skipped</span>
              )}
              {item.kind === 'check' && plan.unit && (
                <span>
                  +{item.amount} {plan.unit}
                </span>
              )}
              <small>
                {start === end
                  ? new Date(item.at).toLocaleTimeString(undefined, {
                      hour: '2-digit',
                      minute: '2-digit',
                    })
                  : stamp(item.at)}
              </small>
            </Row>
            {item.at !== item.recordedAt && (
              <small>Recorded {stamp(item.recordedAt)}</small>
            )}
          </Column>
          {undo && (
            <IconButton
              title='Undo'
              aria-label='Undo'
              type='button'
              color='textLight'
              disabled={saving}
              onClick={() => undo({ kind: 'undo', entry: item.id })}
            >
              <LuUndo2 aria-hidden />
            </IconButton>
          )}
        </Row>
      ))}
    </Period>
  );
}

function Interval({ days }: { days: number }) {
  return days === 1 ? <>, after 1 day</> : <>, after {days} days</>;
}

const Compact = styled.span`
  max-width: 6em;
  overflow: hidden;
  text-overflow: ellipsis;
`;

const Body = styled(Column)`
  overflow-wrap: anywhere;
  small {
    color: ${p => p.theme.colors.textLight};
  }
  label,
  input {
    min-width: 0;
  }
`;

const Period = styled(Column)`
  font-size: 0.9rem;
  padding-block: 0.55rem;
  border-top: 1px solid ${p => p.theme.colors.bg2};
`;

const Outcome = styled.span<{ $done: boolean }>`
  color: ${p => (p.$done ? p.theme.colors.main : p.theme.colors.textLight)};
  background: ${p =>
    p.$done ? p.theme.colors.mainSelectedBg : p.theme.colors.bg1};
  font-size: 0.8rem;
  line-height: 1.55;
  padding-inline: 0.55rem;
  border-radius: 1rem;
`;
