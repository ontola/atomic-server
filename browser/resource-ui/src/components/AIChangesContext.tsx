import { createContext, useContext } from 'react';
import type { JSONContent } from '@tiptap/core';
import type { Resource } from '@tomic/react';

export type AIChangesContextType = {
  /** The resources the assistant edited. Every edit is saved already. */
  changes: string[];
  oldResources: Record<string, Resource>;
  oldDocumentSnapshots: Record<string, JSONContent>;
  /** An edit that is saved: the resource as it was, and what takes it back. */
  reportAIEdit: (originalResource: Resource, undo: () => Promise<void>) => void;
  /** Undo: takes the assistant's edits of this resource back. */
  revertResource: (subject: string) => void;
  /** Keep: ends the review of this resource. */
  acceptChanges: (resource: Resource) => Promise<void>;
  /** Opens the dialog with all edits that are in review. */
  showReview: () => void;
};

export const defaultAIChangesValue: AIChangesContextType = {
  changes: [],
  oldResources: {},
  oldDocumentSnapshots: {},
  reportAIEdit: () => {},
  revertResource: () => {},
  acceptChanges: () => Promise.resolve(),
  showReview: () => {},
};

export const AIChangesContext = createContext<AIChangesContextType>(
  defaultAIChangesValue,
);

type useAIChangesResult = {
  hasAIChanges: (subject: string) => boolean;
} & AIChangesContextType;

export function useAIChanges(): useAIChangesResult {
  const context = useContext(AIChangesContext);
  const { changes } = context;

  const hasAIChanges = (subject: string) => {
    return changes.includes(subject);
  };

  return {
    ...context,
    hasAIChanges,
  };
}
