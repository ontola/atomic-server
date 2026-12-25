// @wc-ignore-file
import {
  asSchema,
  type AssistantModelMessage,
  type ModelMessage,
  type PrepareStepFunction,
  type ToolSet,
} from 'ai';

type AssistantPart = Exclude<AssistantModelMessage['content'], string>[number];

/**
 * Trimming starts at the first and goes on until the second, as parts of the
 * context. The gap is wide on purpose: every change near the start of a prompt
 * makes a local model read all of it again, which takes tens of seconds.
 */
const START_AT = 0.8;
const UNTIL = 0.6;
/** The newest steps, which the model is working from. */
const KEEP_STEPS = 2;
/** Low on purpose (code and subjects cost more tokens than prose): too many
 *  tokens is what must not happen. */
const CHARS_PER_TOKEN = 3;
/** Never fewer tokens than this says, whatever the model counted: some
 *  versions of Ollama leave out what they still had in their cache. */
const MOST_CHARS_PER_TOKEN = 5;
/** What a value in an old step may be long, and what is left of a longer one. */
const SHORT = { most: 400, keep: 160 };
/** The same for the newest steps, when those alone are too much. */
const SHORT_NEWEST = { most: 6000, keep: 4000 };
/** A picture costs its size in pixels, not in base64. */
const PICTURE_CHARS = 4500;

/** Tools that make things: their results hold the subjects of what they made. */
const MAKES = /^(create|add|ensure|import|setup)_/;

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
 * enough the oldest go altogether, except those that made something. The
 * instructions, everything the person or the model wrote and the newest steps
 * stay. Only what is sent changes: the chat keeps all of it.
 */
export async function trimToContext(
  contextLength: number,
  { system, tools }: { system: string; tools: ToolSet },
  trimmed: Trimmed,
): Promise<PrepareStepFunction> {
  const fixed = system.length + (await sizeOfTools(tools));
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
        : (fixed + size) / CHARS_PER_TOKEN;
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
        if (tokens(size) <= until * contextLength) return;
        const before = sizeOf(now(part));
        trimmed.set(part.id!, how);
        size += sizeOf(now(part)) - before;
      }
    };

    if (tokens(size) > START_AT * contextLength) {
      const isLeft = ({ id }: Part) => trimmed.get(id!) !== 'gone';
      trim(old.filter(isLeft), 'short', UNTIL);
      trim(
        old.filter(part => isLeft(part) && !part.made),
        'gone',
        UNTIL,
      );
      trim(newest, 'newest', START_AT);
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
  /** Whether it made something. */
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
      made: calls.some(call => MAKES.test(call.toolName)),
    });
  }

  return parts;
}

function trimStep(
  { messages }: Part,
  how: 'short' | 'newest' | 'gone',
): ModelMessage[] {
  const limit = how === 'newest' ? SHORT_NEWEST : SHORT;

  return messages.flatMap((message): ModelMessage[] => {
    if (message.role === 'tool') {
      if (how === 'gone') return [];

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
      if (how === 'gone')
        return part.type === 'text' || part.type === 'file' ? [part] : [];
      if (part.type === 'reasoning' && how === 'short') return [];
      if (part.type !== 'tool-call') return [part];

      return [{ ...part, input: shortValues(part.input, limit, part) }];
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

function shortText(
  text: string,
  { most, keep }: Limit,
  { toolName }: Tool,
): string {
  if (text.length <= most) return text;

  const again =
    toolName === 'update_app'
      ? 'read the current source with sh, as update_app says'
      : `call ${toolName} again if you need it`;

  return `${text.slice(0, keep)} [… ${text.length - keep} characters left out to save room: ${again}]`;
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
