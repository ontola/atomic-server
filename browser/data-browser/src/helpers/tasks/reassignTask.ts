import { sameAgent, taskSchema, type Resource } from '@tomic/react';
import { includesAgent } from '@tomic/resource-ui/helpers/agentChoices';

/** Re-read at selection time: assignments can change while the picker is open.
 * Transfer one person's place in a single edit, preserving all co-assignees. */
export async function reassignTask(
  task: Resource,
  from: string,
  to: string,
): Promise<boolean> {
  const property = taskSchema.properties.assignees;
  const current = task.get(property) as string[] | undefined;

  if (!current || !includesAgent(current, from) || sameAgent(from, to)) {
    return false;
  }

  const next = current.filter(agent => !sameAgent(agent, from));

  if (!includesAgent(next, to)) next.push(to);

  await task.set(property, next);
  await task.save();

  return true;
}
