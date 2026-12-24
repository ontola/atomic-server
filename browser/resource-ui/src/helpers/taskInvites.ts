import { taskSchema, type Resource } from '@tomic/react';

/**
 * Someone invited by email who is assigned to a task once they accept, as kept
 * in the task's `task/v1/invited`. Everyone who can read the task can read it,
 * so it never holds the address, the invite link or its token.
 */
export interface TaskInvite {
  /** Hash of the invite's signature: recognizes the invite, does not open it. */
  id: string;
  /** The Contact with the address, in the inviter's own private drive. */
  contact?: string;
  /** Who invited them. */
  by: string;
  /** When, in ms. */
  at: number;
  /** Until when the invite can be accepted, in ms. */
  expires?: number;
  /** The assignee they replace once they accept. */
  replaces?: string;
}

const optionalText = (value: unknown): string | undefined =>
  typeof value === 'string' && value ? value : undefined;

/** Reads `task/v1/invited`. Anything malformed is left out. */
export function parseTaskInvites(value: unknown): TaskInvite[] {
  if (!Array.isArray(value)) return [];

  return value.flatMap((entry: unknown) => {
    if (!entry || typeof entry !== 'object') return [];
    const raw = entry as Record<string, unknown>;
    const id = optionalText(raw.id);
    const by = optionalText(raw.by);
    if (!id || !by || typeof raw.at !== 'number') return [];
    const contact = optionalText(raw.contact);
    const replaces = optionalText(raw.replaces);

    return [
      {
        id,
        by,
        at: raw.at,
        ...(contact && { contact }),
        ...(typeof raw.expires === 'number' && { expires: raw.expires }),
        ...(replaces && { replaces }),
      },
    ];
  });
}

export function taskInvitesOf(task: Pick<Resource, 'get'>): TaskInvite[] {
  return parseTaskInvites(task.get(taskSchema.properties.invited));
}

export function isInviteExpired(
  invite: Pick<TaskInvite, 'expires'>,
  now = Date.now(),
): boolean {
  return invite.expires !== undefined && invite.expires <= now;
}
