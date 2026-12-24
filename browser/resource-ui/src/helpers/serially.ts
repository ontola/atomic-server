const queues = new WeakMap<object, Promise<unknown>>();

/**
 * Runs `task` after the earlier tasks for `key`. For edits that read a value,
 * change it and write all of it back: two at once would each start from the
 * same old value, and the last one would undo the other.
 */
export function serially<T>(key: object, task: () => Promise<T>): Promise<T> {
  const run = (queues.get(key) ?? Promise.resolve()).then(task);
  queues.set(
    key,
    run.catch(() => undefined),
  );

  return run;
}
