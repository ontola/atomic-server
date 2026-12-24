import { useState } from 'react';
import { type Resource, useStore } from '@tomic/react';
import { Button } from '@tomic/ui/components/Button';
import { LuTriangleAlert } from 'react-icons/lu';
import { styled } from 'styled-components';
import { setDone } from '../../helpers/tasks/done';
import { TaskParentError } from '../../helpers/tasks/workflow';

/** The error belongs to the checkbox that initiated the change. A second
 * attempt replaces its message, without adding a global error toast. */
export function useTaskCompletion(
  resource: Resource,
  done: boolean,
  canWrite: boolean,
  drive?: string,
  onReady?: (value: boolean) => () => void,
) {
  const store = useStore();
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState<{
    subject: string;
    value: boolean;
    message: string;
  }>();
  const { subject } = resource;

  async function toggle(value: boolean) {
    if (saving || !canWrite) return;
    setSaving(true);
    setFailed(undefined);
    let cancelAnimation: (() => void) | undefined;

    try {
      await setDone(resource, value, store, {
        drive,
        onReady: () => {
          cancelAnimation = onReady?.(value);
        },
      });
    } catch (error) {
      cancelAnimation?.();
      if (error instanceof TaskParentError)
        setFailed({ subject, value, message: error.message });
      else store.notifyError(error);
    }

    setSaving(false);
  }

  const notice = failed?.subject === subject && failed.value !== done && (
    <Notice role='alert'>
      <LuTriangleAlert aria-hidden />
      <span>{failed.message}</span>
      {canWrite && (
        <Button type='button' subtle onClick={() => void toggle(failed.value)}>
          Retry
        </Button>
      )}
    </Notice>
  );

  return { toggle, saving, notice };
}

const Notice = styled.span`
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.25rem 0.5rem;
  flex-basis: 100%;
  color: ${p => p.theme.colors.alert};
  font-size: 0.875rem;
  line-height: 1.4;
  white-space: normal;
  margin-top: 0.25rem;

  > span {
    flex: 1 1 10rem;
    overflow-wrap: anywhere;
  }

  > button {
    font-size: inherit;
    min-height: 2rem;
  }
`;
