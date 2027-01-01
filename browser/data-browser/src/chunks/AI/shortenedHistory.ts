// @wc-ignore-file
import { asSchema, jsonSchema, type ToolSet } from 'ai';

/**
 * What stands in the place of a long input of an earlier call. An object, where
 * tools take text or a list: it is not something to go on with, and no tool
 * accepts it.
 */
export interface ShortenedInput {
  shortened_history: string;
  characters_left_out: number;
  read_it_again?: string;
}

/** What says in a text, such as a result, that it was cut. */
export const leftOut = (count: number, again: string): string =>
  `[… ${count} characters left out to save room: ${again}]`;

/** Either of the two, also when a model copied only a part. */
const COPIED = /… \d+ characters left out|shortened_history/;

/** How to read the source of an app, for whoever has only a part of it. */
export const READ_SOURCE = `cat "$(cat APP | jq -r .entrypoint)" | jq -r '.["plugin-source"]'`;

const isCopied = (input: unknown): boolean =>
  COPIED.test(JSON.stringify(input) ?? '');

/**
 * The same tools, which refuse what a model copied from its shortened history.
 * A model once put the note itself in the code of an app, and then looked for
 * the mistake elsewhere. What tools ask for stays the same.
 */
export function refuseShortened(tools: ToolSet): ToolSet {
  return Object.fromEntries(
    Object.entries(tools).map(([name, tool]) => {
      const { execute, inputSchema } = tool;
      if (!execute) return [name, tool];
      const schema = asSchema(inputSchema);

      return [
        name,
        {
          ...tool,
          // The shape is wrong too, but that would only say that a text was
          // expected.
          inputSchema: jsonSchema(() => schema.jsonSchema, {
            validate: value =>
              isCopied(value) || !schema.validate
                ? { success: true, value }
                : schema.validate(value),
          }),
          execute: (input: never, options: never) => {
            if (isCopied(input))
              throw new Error(
                `Nothing was done: you copied a note from the chat history into ${name}. Long texts of earlier steps are shortened to save room, and the note says so. It is not the text itself. Read the real text first (the source of an app with sh: \`${READ_SOURCE}\`), then call ${name} with that.`,
              );

            return execute(input, options);
          },
        },
      ];
    }),
  ) as ToolSet;
}
