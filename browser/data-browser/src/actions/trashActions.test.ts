import { conversations, server } from '@tomic/react';
import { describe, expect, it } from 'vitest';
import { resourceActions } from './resourceActions';
import type { ActionContext } from './types';

const DRIVE = 'atomic:drive';
const TRASH = 'atomic:trash';

const make = (
  subject: string,
  parent?: string,
  classes: string[] = [],
  creator?: string,
  writers?: string[],
): ActionContext =>
  ({
    canWrite: true,
    drive: DRIVE,
    subject,
    parent,
    trashFolder: TRASH,
    privateDrive: 'did:ad:home',
    store: { getAgent: () => ({ subject: 'atomic:agent:me' }) },
    resource: {
      getClasses: () => classes,
      getCreatedBy: () => creator,
      get: () => writers,
    },
  }) as unknown as ActionContext;

const available = (id: string, ctx: ActionContext) =>
  resourceActions.find(a => a.id === id)!.available?.(ctx) ?? true;

describe('trash and delete availability', () => {
  it('offers Move to Trash, not permanent delete, for an ordinary item', () => {
    const ctx = make('atomic:item', DRIVE);

    expect(available('trash', ctx)).toBe(true);
    expect(available('delete', ctx)).toBe(false);
  });

  it('offers only permanent delete for an item inside the Trash', () => {
    const ctx = make('atomic:item', TRASH);

    expect(available('trash', ctx)).toBe(false);
    expect(available('delete', ctx)).toBe(true);
  });

  it('updates actions as the drive and item load after a reload', () => {
    const ctx = make('atomic:item', TRASH);
    const loading = { ...ctx, trashFolder: undefined };

    expect(available('restore', loading)).toBe(false);
    expect(available('restore', ctx)).toBe(true);
    expect(available('trash', ctx)).toBe(false);

    const restored = { ...ctx, parent: DRIVE };
    expect(available('restore', restored)).toBe(false);
    expect(available('trash', restored)).toBe(true);
  });

  it('never moves the drive or the Trash folder into the Trash', () => {
    for (const subject of [DRIVE, TRASH]) {
      const ctx = make(subject, undefined);

      expect(available('trash', ctx)).toBe(false);
      expect(available('delete', ctx)).toBe(true);
    }
  });

  it('deletes a drive that is not open for good, never the personal one or somebody else’s', () => {
    const drive = (subject: string, creator?: string, writers?: string[]) =>
      make(subject, undefined, [server.classes.drive], creator, writers);

    const deletable = (ctx: ActionContext) => {
      expect(available('trash', ctx)).toBe(false);

      return available('delete', ctx);
    };

    expect(deletable(drive('atomic:other', 'did:ad:agent:me'))).toBe(true);
    // An old drive names no creator: whoever comes first in its write rights.
    const old = (...writers: string[]) =>
      deletable(drive('atomic:other', undefined, writers));
    expect(old('did:ad:agent:me', 'atomic:agent:them')).toBe(true);
    expect(old('atomic:agent:them', 'atomic:agent:me')).toBe(false);
    expect(old()).toBe(false);
    expect(deletable(drive('atomic:other', 'atomic:agent:them'))).toBe(false);
    expect(deletable(drive('atomic:home', 'atomic:agent:me'))).toBe(false);
    expect(
      deletable({
        ...drive('atomic:other', 'atomic:agent:me'),
        privateDrive: undefined,
      }),
    ).toBe(false);
  });

  it('never offers trash or delete for a conversation', () => {
    const ctx = make('atomic:chat', undefined, [
      conversations.classes.conversation,
    ]);

    expect(available('trash', ctx)).toBe(false);
    expect(available('delete', ctx)).toBe(false);
  });
});
