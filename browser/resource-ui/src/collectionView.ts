import type { ReactNode } from 'react';
import type { Collection, JSONValue, Property, Resource } from '@tomic/react';

export interface FramePoint {
  x: number;
  y: number;
}

export interface TimerGridHost {
  snapshot: unknown;
  computed(row: Resource): Record<string, string>;
  rowAction(key: string, row: Resource): Promise<void>;
  request(
    command: string,
    args: Record<string, unknown>,
    point?: FramePoint,
  ): unknown;
}

export interface CollectionViewHost {
  table: Resource;
  tableClass: Resource;
  collection: Collection;
  view?: string;
  properties: Property[];
  columns: Property[];
  bindings: Record<string, string>;
  canWrite: boolean;
  sorting?: {
    property?: string;
    descending: boolean;
    set(property: string): void;
  };
  openRow(subject: string): void;
  navigate(subject: string): void;
  /** The resource menu for a row, at a point in the host's viewport. */
  openMenu?(subject: string, point: FramePoint): void;
  createRow(properties: Record<string, JSONValue | null>): Promise<Resource>;
  setDefault(property: string, value: JSONValue): Promise<void>;
  timer?: {
    exclusive: boolean;
    members(): Promise<string[]>;
    setExclusive(exclusive: boolean): Promise<void>;
  };
  timerGrid?: TimerGridHost;
  dashboard?: {
    snapshot: unknown;
    request(
      action: string,
      args: Record<string, unknown>,
      active: () => boolean,
    ): Promise<unknown>;
  };
  presence?: {
    rows: Map<string, { agent: string; dragging?: boolean }[]>;
    setActiveCard(row: string | undefined, dragging?: boolean): void;
  };
}

/** An inverse relation on the rows of the active collection. */
export interface CollectionViewRelation {
  property: string;
  class: string;
  fields: string[];
}

export interface CollectionViewBundle {
  layout?: 'timer-grid';
  related?: Record<string, CollectionViewRelation>;
  url: string;
  sha256: string;
  version: string;
}

export type AppFrameHostProps =
  | { app: string; drive: string; table?: string; view?: string }
  | {
      bundle: CollectionViewBundle;
      collectionView: CollectionViewHost;
      onFallback(): void;
      overlay?: ReactNode;
    };
