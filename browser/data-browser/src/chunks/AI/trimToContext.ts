// @wc-ignore-file
import { leftOut, type ShortenedInput } from './shortenedHistory';
import { MAX_OLLAMA_CONTEXT } from './useOllamaModelContext';
import {
  asSchema,
  type AssistantModelMessage,
  type ModelMessage,
  type PrepareStepFunction,
  type ToolSet,
} from 'ai';

type AssistantPart = Exclude<AssistantModelMessage['content'], string>[number];

/** The most a prompt may take of the context. Less when an answer can be
 *  longer than the rest, but never under half. */
const MOST = 0.8;
const LEAST = 0.5;
/** The newest steps, which the model is working from. */
const KEEP_STEPS = 2;
/** Low on purpose (code and subjects cost more tokens than prose): too many
 *  tokens is what must not happen. */
const CHARS_PER_TOKEN = 3;
/** The instructions and tools are English prose, for which 3.9 was counted. */
const INSTRUCTION_CHARS_PER_TOKEN = 3.75;
/** Never fewer tokens than this says, whatever the model counted: some
 *  versions of Ollama leave out what they still had in their cache. */
const MOST_CHARS_PER_TOKEN = 5;
/** What a value in an old step may be long, and what is left of a longer one. */
const SHORT = { most: 400, keep: 160 };
/** The same for the newest steps, when those alone are too much. */
const SHORT_NEWEST = { most: 6000, keep: 4000 };
/** A picture costs its size in pixels, not in base64. */
const PICTURE_CHARS = 4500;

/** What is left of an old step that may have made something. */
const SHORTEST = { most: 140, keep: 40 };

/** Tools that make things: their results hold the subjects of what they made. */
const MAKES = /^(create|add|ensure|import|setup)_/;
/** Tools whose script may have made something, which nothing else tells. */
const SCRIPTS = /^(sh|run_code)$/;

/**
 * What was trimmed, by the id of a step's first tool call. Kept by the caller
 * for as long as the chat is open, so what was trimmed once stays the same.
 */
export type Trimmed = Map<string, 'short' | 'newest' | 'gone'>;

/**
 * Keeps a tool loop within the context of its model.
 *
 * A reply of many steps sends every earlier step along again. Past its context
 * a model silently loses the start of the prompt (the instructions and the
 * question), or the machine runs out of memory. So the oldest steps are
 * shortened first: long inputs and results, such as the versions of an app,
 * make place for a note that says how to read them again. When that is not
 * enough the oldest go altogether, or stay in a few words when they may have
 * made something: a model that no longer sees it did would do it again. The
 * instructions, everything the person or the model wrote and the newest steps
 * stay. Only what is sent changes: the chat keeps all of it.
 *
 * Throws when the instructions alone are more than the model can read.
 */
export async function trimToContext(
  { context, answer = 0 }: { context: number; answer?: number },
  { system, tools }: { system: string; tools: ToolSet },
  trimmed: Trimmed,
): Promise<PrepareStepFunction> {
  const fixed = system.length + (await sizeOfTools(tools));
  if (fixed / MOST_CHARS_PER_TOKEN > context)
    throw new Error(
      `This model reads at most ${context} tokens at once, and the instructions and tools of the assistant are more than that. Choose a model with a larger context, or in Ollama raise its num_ctx. ${MAX_OLLAMA_CONTEXT} is enough.`,
    );
  /** Where trimming starts: from there on an answer may not fit. */
  const startAt = Math.max(
    LEAST * context,
    Math.min(MOST * context, context - answer),
  );
  let sent = 0;

  return ({ messages, steps }) => {
    // What the model counted itself, and an estimate of what was added since.
    const counted = steps.at(-1)?.usage.inputTokens;
    const tokens = (size: number) =>
      counted
        ? Math.max(
            counted + (size - sent) / CHARS_PER_TOKEN,
            (fixed + size) / MOST_CHARS_PER_TOKEN,
          )
        : fixed / INSTRUCTION_CHARS_PER_TOKEN + size / CHARS_PER_TOKEN;
    const parts = splitSteps(messages);
    const toolSteps = parts.filter(part => part.id !== undefined);
    const old = toolSteps.slice(0, -KEEP_STEPS);
    const newest = toolSteps.slice(-KEEP_STEPS);

    const now = (part: Part) =>
      part.id === undefined || !trimmed.has(part.id)
        ? part.messages
        : trimStep(part, trimmed.get(part.id)!);
    let size = sizeOf(parts.flatMap(now));

    const trim = (
      candidates: Part[],
      how: 'short' | 'newest' | 'gone',
      until: number,
    ) => {
      for (const part of candidates) {
        if (tokens(size) <= until) return;
        const before = sizeOf(now(part));
        trimmed.set(part.id!, how);
        size += sizeOf(now(part)) - before;
      }
    };

    if (tokens(size) > startAt) {
      // Halfway to what can't be left out. The gap is wide on purpose: every
      // change near the start of a prompt makes a local model read all of it
      // again, which takes tens of seconds.
      const until = Math.min(startAt, (tokens(0) + startAt) / 2);
      const isLeft = ({ id }: Part) => trimmed.get(id!) !== 'gone';
      trim(old.filter(isLeft), 'short', until);
      if (tokens(size) > startAt) trim(old.filter(isLeft), 'gone', until);
      trim(newest.slice(0, -1), 'newest', startAt);
      // The model works from this one: whole, even if that leaves less room
      // for the answer, as long as there is some.
      trim(newest.slice(-1), 'newest', MOST * context);
    }

    sent = size;

    return { messages: parts.flatMap(now) };
  };
}

/** A message, or the tool calls of one step together with their results. */
interface Part {
  messages: ModelMessage[];
  /** Of a step with tool calls: the id of the first. */
  id?: string;
  /** Whether it made something, or may have. */
  made?: boolean;
}

function splitSteps(messages: ModelMessage[]): Part[] {
  const parts: Part[] = [];

  for (const message of messages) {
    if (message.role === 'tool') {
      const step = parts.at(-1);
      if (step) step.messages.push(message);
      else parts.push({ messages: [message] });
      continue;
    }

    const calls =
      message.role === 'assistant' && typeof message.content !== 'string'
        ? message.content.filter(part => part.type === 'tool-call')
        : [];
    parts.push({
      messages: [message],
      id: calls[0]?.toolCallId,
      made: calls.some(
        ({ toolName }) => MAKES.test(toolName) || SCRIPTS.test(toolName),
      ),
    });
  }

  return parts;
}

function trimStep(
  { messages, made }: Part,
  how: 'short' | 'newest' | 'gone',
): ModelMessage[] {
  const limit = { newest: SHORT_NEWEST, short: SHORT, gone: SHORTEST }[how];
  const gone = how === 'gone' && !made;

  return messages.flatMap((message): ModelMessage[] => {
    if (message.role === 'tool') {
      if (gone) return [];

      return [
        {
          ...message,
          content: message.content.map(part =>
            part.type !== 'tool-result' || MAKES.test(part.toolName)
              ? part
              : { ...part, output: shortOutput(part.output, limit, part) },
          ),
        },
      ];
    }

    if (message.role !== 'assistant' || typeof message.content === 'string')
      return [message];

    const content = message.content.flatMap((part): AssistantPart[] => {
      if (gone)
        return part.type === 'text' || part.type === 'file' ? [part] : [];
      if (part.type === 'reasoning' && how !== 'newest') return [];
      if (part.type !== 'tool-call') return [part];

      return [{ ...part, input: shortInput(part.input, limit, part) }];
    });

    return content.length > 0 ? [{ ...message, content }] : [];
  });
}

type Limit = typeof SHORT;
type Tool = { toolName: string };
type ToolOutput = Extract<
  Extract<ModelMessage, { role: 'tool' }>['content'][number],
  { type: 'tool-result' }
>['output'];

function shortOutput(output: ToolOutput, limit: Limit, tool: Tool): ToolOutput {
  switch (output.type) {
    case 'text':
    case 'error-text':
      return { ...output, value: shortText(output.value, limit, tool) };
    case 'json':
    case 'error-json':
      return {
        ...output,
        value: shortValues(output.value, limit, tool) as typeof output.value,
      };

    case 'content': {
      const text = JSON.stringify(output.value);

      return text.length > limit.most
        ? { type: 'text', value: shortText(text, limit, tool) }
        : output;
    }

    default:
      return output;
  }
}

/** Shortens long inputs. What is left is not of the kind that the tool takes
 *  (`ShortenedInput`), so that it can't be taken for the real thing. */
function shortInput(input: unknown, limit: Limit, tool: Tool): unknown {
  if (typeof input !== 'object' || input === null) return input;

  return Object.fromEntries(
    Object.entries(input).map(([key, own]) => {
      const text = typeof own === 'string' ? own : (JSON.stringify(own) ?? '');
      if (text.length <= limit.most) return [key, own];

      return [
        key,
        {
          shortened_history: text.slice(0, limit.keep),
          characters_left_out: text.length - limit.keep,
          ...(limit === SHORTEST ? {} : { read_it_again: howToRead(tool) }),
        } satisfies ShortenedInput,
      ];
    }),
  );
}

/** Shortens long values. The keys and the short values stay: the subject of
 *  the app that was changed, how it ran. */
function shortValues(value: unknown, limit: Limit, tool: Tool): unknown {
  if (typeof value === 'string') return shortText(value, limit, tool);
  if (typeof value !== 'object' || value === null) return value;
  if (Array.isArray(value))
    return JSON.stringify(value).length > limit.most
      ? [shortText(JSON.stringify(value), limit, tool)]
      : value;

  return Object.fromEntries(
    Object.entries(value).map(([key, own]) => {
      const text = typeof own === 'string' ? own : (JSON.stringify(own) ?? '');

      return [
        key,
        text.length > limit.most ? shortText(text, limit, tool) : own,
      ];
    }),
  );
}

function shortText(text: string, { most, keep }: Limit, tool: Tool): string {
  if (text.length <= most) return text;

  return `${text.slice(0, keep)} ${leftOut(text.length - keep, howToRead(tool))}`;
}

function howToRead({ toolName }: Tool): string {
  if (toolName === 'update_app')
    return 'read the current source with sh, as update_app says';

  return SCRIPTS.test(toolName)
    ? 'it ran; run it again only to read'
    : `call ${toolName} again if you need it`;
}

function sizeOf(messages: ModelMessage[]): number {
  return (
    JSON.stringify(messages, (key, value) =>
      value instanceof Uint8Array ||
      (/^(data|image|url)$/.test(key) &&
        typeof value === 'string' &&
        value.length > PICTURE_CHARS)
        ? '.'.repeat(PICTURE_CHARS)
        : value,
    ) ?? ''
  ).length;
}

async function sizeOfTools(tools: ToolSet): Promise<number> {
  const described = await Promise.all(
    Object.entries(tools).map(async ([name, { description, inputSchema }]) => [
      name,
      description,
      await asSchema(inputSchema).jsonSchema,
    ]),
  );

  return JSON.stringify(described).length;
}
