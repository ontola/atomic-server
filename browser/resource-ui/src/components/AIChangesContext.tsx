import { createContext, useContext } from 'react';
import type { JSONContent } from '@tiptap/core';
import type { Resource } from '@tomic/react';

export type AIChangesContextType = {
  changes: string[];
  /** Of `changes`, the ones that are saved already and can only be undone. */
  savedChanges: string[];
  oldResources: Record<string, Resource>;
  oldDocumentSnapshots: Record<string, JSONContent>;
  /** With `undo`: the edit is saved already and `undo` takes it back. */
  reportAIEdit: (
    originalResource: Resource,
    undo?: () => Promise<void>,
  ) => void;
  revertResource: (subject: string) => void;
  acceptChanges: (resource: Resource) => Promise<void>;
};

export const defaultAIChangesValue: AIChangesContextType = {
  changes: [],
  savedChanges: [],
  oldResources: {},
  oldDocumentSnapshots: {},
  reportAIEdit: () => {},
  revertResource: () => {},
  acceptChanges: () => Promise.resolve(),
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
