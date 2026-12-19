import { useCallback, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import styled from 'styled-components';
import type { JSONContent } from '@tiptap/core';
import { Button } from '@tomic/ui/components/Button';
import { useResource, useStore, type Resource } from '@tomic/react';
import { Dialog, useDialog } from '@tomic/resource-ui/components/Dialog/index';
import {
  ResourceDiff,
  useResourceDiff,
} from '@tomic/resource-ui/components/ResourceDiff/ResourceDiff';
import { Details } from '@tomic/ui/components/Details';
import { Column, Row } from '@tomic/ui/components/Row';
import toast from 'react-hot-toast';
import {
  IconButton,
  IconButtonVariant,
} from '@tomic/ui/components/IconButton/IconButton';
import { FaCheck, FaXmark } from 'react-icons/fa6';
import { plural } from '@tomic/resource-ui/helpers/plural';
import {
  hasDocumentContent,
  readDocumentV2TiptapJson,
} from '@tomic/resource-ui/chunks/RTE/readDocumentV2TiptapJson';
import type { AIChangesContextType } from '@tomic/resource-ui/components/AIChangesContext';

export const AIChangesRuntime: React.FC<{
  setValue: React.Dispatch<React.SetStateAction<AIChangesContextType>>;
  onRuntimeReady: () => void;
}> = ({ setValue, onRuntimeReady }) => {
  const store = useStore();
  const [changes, setChanges] = useState<string[]>([]);
  const [oldResources, setOldResources] = useState<Record<string, Resource>>(
    {},
  );
  const [oldDocumentSnapshots, setOldDocumentSnapshots] = useState<
    Record<string, JSONContent>
  >({});
  // Every edit is saved already; this is what takes each back.
  const [undos, setUndos] = useState<Record<string, () => Promise<void>>>({});

  const [dialogProps, showDialog, hideDialog, dialogVisible] = useDialog();

  const hasReportedReadyRef = useRef(false);

  const removeTrackedChange = useCallback(
    (subject: string) => {
      let nextCount = 0;
      flushSync(() => {
        setChanges(prev => {
          const next = prev.filter(c => c !== subject);
          nextCount = next.length;

          return next;
        });
        setOldResources(prev => {
          const newResources = { ...prev };
          delete newResources[subject];

          return newResources;
        });
        setOldDocumentSnapshots(prev => {
          const next = { ...prev };
          delete next[subject];

          return next;
        });
        setUndos(prev => {
          const next = { ...prev };
          delete next[subject];

          return next;
        });
      });

      if (nextCount === 0) {
        hideDialog();
      }
    },
    [hideDialog],
  );

  const reportAIEdit = useCallback(
    (originalResource: Resource, undo: () => Promise<void>) => {
      const subject = originalResource.subject;
      let documentSnapshot: JSONContent | undefined;

      if (hasDocumentContent(originalResource)) {
        const read = readDocumentV2TiptapJson(originalResource, store);

        if (read.ok) {
          documentSnapshot = read.docJson;
        }
      }

      flushSync(() => {
        // Each undo takes back its own edit, so the newest goes first.
        setUndos(prev => {
          const earlier = prev[subject];

          return {
            ...prev,
            [subject]: earlier ? () => undo().then(earlier) : undo,
          };
        });
        setOldResources(prev => {
          if (prev[subject]) return prev;

          return {
            ...prev,
            [subject]: originalResource,
          };
        });

        if (documentSnapshot) {
          setOldDocumentSnapshots(prev => {
            if (prev[subject]) return prev;

            return {
              ...prev,
              [subject]: documentSnapshot!,
            };
          });
        }

        setChanges(prev => {
          if (prev.includes(subject)) {
            return prev;
          }

          return [...prev, subject];
        });
      });
    },
    [store],
  );

  const revertResource = useCallback(
    async (subject: string) => {
      try {
        await undos[subject]?.();
      } catch (error) {
        console.error(error);
        toast.error('Failed to save changes');

        return;
      }

      removeTrackedChange(subject);
    },
    [undos, removeTrackedChange],
  );

  // Saved already: keeping it only ends the review.
  const acceptChanges = useCallback(
    async (resource: Resource) => removeTrackedChange(resource.subject),
    [removeTrackedChange],
  );

  useEffect(() => {
    setValue({
      changes,
      oldResources,
      oldDocumentSnapshots,
      reportAIEdit,
      revertResource,
      acceptChanges,
    });

    if (!hasReportedReadyRef.current) {
      hasReportedReadyRef.current = true;
      onRuntimeReady();
    }
  }, [
    changes,
    oldResources,
    oldDocumentSnapshots,
    reportAIEdit,
    revertResource,
    acceptChanges,
    setValue,
    onRuntimeReady,
  ]);

  return (
    <>
      {changes.length > 0 && (
        <FloatingReviewEditsButton
          onClick={() => {
            showDialog();
          }}
          editCount={changes.length}
        />
      )}
      <Dialog {...dialogProps} width='80ch'>
        {dialogVisible && (
          <>
            <Dialog.Title>
              <h1>Review Edits</h1>
            </Dialog.Title>
            <Dialog.Content>
              <Column>
                {changes.map(change => (
                  <DiffItem
                    key={change}
                    originalResource={oldResources[change]}
                    onRevert={() => revertResource(change)}
                    onAccept={acceptChanges}
                  />
                ))}
              </Column>
            </Dialog.Content>
          </>
        )}
      </Dialog>
    </>
  );
};

interface FloatingReviewEditsButtonProps {
  onClick: () => void;
  editCount: number;
}

const FloatingReviewEditsButton: React.FC<FloatingReviewEditsButtonProps> = ({
  onClick,
  editCount,
}) => {
  return (
    <FloatingWrapper>
      <Button onClick={onClick}>
        Review {editCount} {plural(editCount, ['edit', 'edits'])}
      </Button>
    </FloatingWrapper>
  );
};

interface DiffItemProps {
  originalResource: Resource;
  onRevert: () => void;
  onAccept: (resource: Resource) => void;
}

const DiffItem: React.FC<DiffItemProps> = ({
  originalResource,
  onRevert,
  onAccept,
}) => {
  const currentResource = useResource(originalResource.subject);
  const diff = useResourceDiff(originalResource, currentResource);

  return (
    <Details
      title={
        <Row center justify='space-between'>
          <h2>{currentResource.title}</h2>
          <ConfirmChangesButtons
            onRevert={onRevert}
            onConfirm={() => onAccept(currentResource)}
          />
        </Row>
      }
      summaryClickable={false}
      initialState={true}
    >
      <StyledResourceDiff diff={diff} />
    </Details>
  );
};

interface ConfirmChangesButtonsProps {
  onRevert: () => void;
  onConfirm: () => void;
}

const ConfirmChangesButtons: React.FC<ConfirmChangesButtonsProps> = ({
  onRevert,
  onConfirm,
}) => {
  return (
    <Row center>
      <span>Saved</span>
      <IconButton title='Undo' onClick={onRevert}>
        <FaXmark />
      </IconButton>
      <IconButton
        variant={IconButtonVariant.Colored}
        color='main'
        title='Keep'
        onClick={onConfirm}
      >
        <FaCheck />
      </IconButton>
    </Row>
  );
};

const FloatingWrapper = styled.div`
  position: fixed;
  bottom: 1rem;
  right: 2rem;
  z-index: 1000;
`;

const StyledResourceDiff = styled(ResourceDiff)`
  margin-top: 0.5rem;
`;
