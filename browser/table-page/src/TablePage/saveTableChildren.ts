import { perfSpan, type Resource, type SaveOptions } from '@tomic/react';

type ChildSpan = 'table.row' | 'table.view' | 'table.tag';

/** Mint in spec order, including for resumable installations. Once their parent
 * is durable, independent children can wait for storage and the server together. */
export async function saveTableChildren<T>(
  inputs: readonly T[],
  span: ChildSpan | ((input: T) => ChildSpan),
  create: (input: T) => Promise<Resource>,
  options: {
    sequential?: boolean;
    saveOptions?: SaveOptions;
  } = {},
): Promise<string[]> {
  const subjects: string[] = [];
  const batchSize = options.sequential ? 1 : 8;

  for (let offset = 0; offset < inputs.length; offset += batchSize) {
    const batch: Array<{ resource: Resource; end: () => void }> = [];

    for (const input of inputs.slice(offset, offset + batchSize)) {
      const end = perfSpan(typeof span === 'function' ? span(input) : span);
      const resource = await create(input);
      batch.push({ resource, end });
      subjects.push(resource.subject);
    }

    const writes = await Promise.allSettled(
      batch.map(async ({ resource, end }) => {
        await resource.save(options.saveOptions);
        end();
      }),
    );
    const failure = writes.find(write => write.status === 'rejected');
    if (failure) throw failure.reason;
  }

  return subjects;
}
