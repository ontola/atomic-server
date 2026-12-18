import { z } from 'zod';

// The AI SDK advertises the input side of a pipe. z.json() alone emits a
// recursive $ref that some providers cannot expand, even on a turn that
// never calls this tool. Still validate the entire value before execution.
export const toolJsonValue = z.unknown().pipe(z.json());
