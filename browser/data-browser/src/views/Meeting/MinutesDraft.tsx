import { useCallback, useEffect, useRef, useState } from 'react';
import { FaWandMagicSparkles } from 'react-icons/fa6';
import { Button } from '@tomic/ui/components/Button';
import { Row, Column } from '@tomic/ui/components/Row';
import {
  InputWrapper,
  TextAreaStyled,
} from '@tomic/ui/components/forms/InputStyles';
import { getRegisteredCollaborativeDocumentEditor } from '@chunks/RTE/collaborativeDocumentEditorRegistry';
import { useAISettings } from '@components/AI/AISettingsContext';
import { SimpleErrorBlock } from '@components/ErrorLook';
import { onManagedLogout } from '@helpers/managed/session';
import { minutesContent } from './minutesContent';
import type { MinutesError } from './generateMinutes';

function minutesErrorMessage(error: unknown) {
  switch ((error as Partial<MinutesError> | undefined)?.code) {
    case 'empty':
      return 'There is no transcript yet.';
    case 'noModel':
      return 'Enable an AI model to draft meeting minutes.';
    case 'tooLong':
      return 'This meeting is too long to draft minutes in one go.';
    case 'unusable':
      return 'AI did not return a usable draft. Please try again.';
    default:
      return 'Could not draft minutes. Check your AI settings and try again.';
  }
}

interface Props {
  subject: string;
  transcript: string;
  draft?: string;
  setDraft: (value: string | undefined) => void;
  onAdded: () => void;
}

export function MinutesDraft({
  subject,
  transcript,
  draft,
  setDraft,
  onAdded,
}: Props) {
  const settings = useAISettings();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const task = useRef<AbortController | null>(null);

  const cancel = useCallback(() => {
    task.current?.abort();
    task.current = null;
    setBusy(false);
    setDraft(undefined);
    setError(undefined);
  }, [setDraft]);

  useEffect(() => {
    const off = onManagedLogout(cancel);

    return () => {
      off();
      task.current?.abort();
    };
  }, [cancel]);

  async function generate() {
    if (task.current) return;
    const controller = new AbortController();
    task.current = controller;
    setError(undefined);
    setBusy(true);
    const notes = getRegisteredCollaborativeDocumentEditor(subject)?.getText();

    try {
      const { generateMinutes } = await import('./generateMinutes');
      const result = await generateMinutes({
        settings,
        transcript,
        notes,
        signal: controller.signal,
      });
      if (!controller.signal.aborted) setDraft(result);
    } catch (e) {
      if (!controller.signal.aborted) setError(minutesErrorMessage(e));
    }

    if (!controller.signal.aborted) {
      setBusy(false);
      task.current = null;
    }
  }

  function addToNotes() {
    // Use the current end, including any edits made while reviewing the draft.
    const editor = getRegisteredCollaborativeDocumentEditor(subject);

    if (
      !draft ||
      !editor?.isEditable ||
      !editor.commands.insertContentAt(
        editor.state.doc.content.size,
        minutesContent(draft),
        { updateSelection: false },
      )
    ) {
      setError(
        'Could not add the minutes. Check that you can edit this meeting.',
      );

      return;
    }

    onAdded();
  }

  return (
    <Column gap='0.7rem'>
      {error && <SimpleErrorBlock role='alert'>{error}</SimpleErrorBlock>}
      {draft === undefined && (
        <Row center wrapItems gap='0.6rem'>
          <Button
            onClick={generate}
            disabled={busy}
            loading={busy ? 'Drafting…' : undefined}
          >
            <FaWandMagicSparkles /> Draft minutes
          </Button>
          {busy && (
            <Button ghost onClick={cancel}>
              Cancel
            </Button>
          )}
          <small>
            Your AI model will receive the transcript and meeting notes.
          </small>
        </Row>
      )}
      {draft !== undefined && (
        <>
          <label htmlFor='minutes-draft'>
            Review the draft before adding it below your notes.
          </label>
          <InputWrapper>
            <TextAreaStyled
              id='minutes-draft'
              rows={9}
              value={draft}
              onChange={event => setDraft(event.target.value)}
            />
          </InputWrapper>
          <Row center wrapItems>
            <Button onClick={addToNotes} disabled={!draft.trim()}>
              Add to notes
            </Button>
            <Button ghost onClick={cancel}>
              Discard draft
            </Button>
          </Row>
        </>
      )}
    </Column>
  );
}
