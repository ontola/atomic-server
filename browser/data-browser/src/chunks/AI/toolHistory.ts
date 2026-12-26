// @wc-ignore-file
import {
  convertToModelMessages,
  getToolName,
  isToolUIPart,
  type ToolUIPart,
  type DynamicToolUIPart,
  type ModelMessage,
} from 'ai';
import { ai, type JSONValue } from '@tomic/react';
import type { AtomicUIMessage } from './types';

const TEXT_MEDIA_TYPES = new Set([
  'application/json',
  'application/ld+json',
  'application/xml',
  'application/x-ndjson',
  'application/yaml',
  'application/x-yaml',
  'application/toml',
  'application/javascript',
  'application/x-javascript',
  'application/typescript',
  'application/sql',
  'application/x-sh',
  'application/x-httpd-php',
  'application/csv',
  'application/rtf',
]);

const TEXT_EXTENSIONS = new Set([
  'csv',
  'tsv',
  'txt',
  'md',
  'markdown',
  'json',
  'jsonl',
  'ndjson',
  'yaml',
  'yml',
  'toml',
  'xml',
  'html',
  'htm',
  'svg',
  'css',
  'js',
  'mjs',
  'cjs',
  'ts',
  'tsx',
  'jsx',
  'py',
  'rs',
  'go',
  'java',
  'kt',
  'c',
  'h',
  'cpp',
  'hpp',
  'cs',
  'rb',
  'php',
  'sh',
  'bash',
  'sql',
  'ini',
  'cfg',
  'conf',
  'env',
  'log',
  'rtf',
  'tex',
  'bib',
  'srt',
  'vtt',
  'ics',
  'vcf',
  'ttl',
  'nt',
  'nq',
  'rdf',
  'jsonld',
  'graphql',
  'diff',
  'patch',
]);

/** Whether a file can be read as text, by media type or (for blank/generic types) file extension. */
export function isTextLikeFile(mediaType: string, filename?: string): boolean {
  const type = mediaType.split(';')[0].trim().toLowerCase();

  if (
    type.startsWith('text/') ||
    TEXT_MEDIA_TYPES.has(type) ||
    type.endsWith('+json') ||
    type.endsWith('+xml')
  ) {
    return true;
  }

  // Browsers often report '' or application/octet-stream for csv, md, etc.
  if (
    type === '' ||
    type === 'application/octet-stream' ||
    type.startsWith('application/vnd.ms-excel')
  ) {
    const ext = filename?.split('.').pop()?.toLowerCase();

    return !!ext && TEXT_EXTENSIONS.has(ext);
  }

  return false;
}

function decodeDataUrl(url: string): string | undefined {
  const match = /^data:([^,]*),(.*)$/s.exec(url);

  if (!match) return undefined;

  try {
    if (/;base64/i.test(match[1])) {
      const bytes = Uint8Array.from(atob(match[2]), c => c.charCodeAt(0));

      return new TextDecoder().decode(bytes);
    }

    return decodeURIComponent(match[2]);
  } catch {
    return undefined;
  }
}

/** The included AI only takes text and photos, so text-like files are sent as text. */
function textFileToTextPart(part: {
  type: string;
  url?: string;
  mediaType?: string;
  filename?: string;
}) {
  if (
    part.type !== 'file' ||
    !part.url ||
    !isTextLikeFile(part.mediaType ?? '', part.filename)
  ) {
    return undefined;
  }

  const text = decodeDataUrl(part.url);

  if (text === undefined) return undefined;

  const fence = text.includes('```') ? '~~~~' : '```';

  return {
    type: 'text' as const,
    text: `Attached file "${part.filename ?? 'file'}":\n${fence}\n${text}\n${fence}`,
  };
}

type Parts = AtomicUIMessage['parts'];

/** Leaves out a step that is only thinking: it was broken off before anything
 *  came of it, and can be very long. */
function withoutLooseThinking(parts: Parts): Parts {
  const steps: Parts[] = [[]];

  for (const part of parts) {
    if (part.type === 'step-start') steps.push([]);
    steps.at(-1)!.push(part);
  }

  return steps
    .filter(step =>
      step.some(
        part =>
          part.type !== 'step-start' &&
          part.type !== 'reasoning' &&
          !(part.type === 'text' && !part.text.trim()),
      ),
    )
    .flat();
}

const CUT_OFF_NOTE =
  'Your last answer was cut off, because it got too long. Go on from there. Think less, and take one small step at a time.';

/** Only repairs the outgoing model history; never replays tools or rewrites saved history. */
export async function modelMessagesWithToolRecovery(
  messages: AtomicUIMessage[],
): Promise<ModelMessage[]> {
  const annotated = messages.map(message => ({
    ...message,
    parts: withoutLooseThinking(message.parts).map(part => {
      const asText = textFileToTextPart(part);

      if (asText) return asText;

      if (
        isToolUIPart(part) &&
        (part.state === 'input-streaming' || part.state === 'input-available')
      ) {
        return {
          type: 'text' as const,
          text: `Previous tool call ${part.toolCallId} (${getToolName(part)}) has no recorded result. Its outcome is unknown. Check current state before retrying any operation that could already have taken effect.`,
        };
      }

      return part;
    }),
  }));

  const history = await convertToModelMessages(annotated);

  return messages.at(-1)?.metadata?.finishReason === 'length'
    ? [...history, { role: 'user', content: CUT_OFF_NOTE }]
    : history;
}

/**
 * Leaves out what a local model thought before the last message of the person.
 * Qwen and others are made to get back only the thinking of the tool loop they
 * are in: Ollama asks for that, and it is what the loop itself sends along.
 */
export function withoutEarlierThinking(
  messages: ModelMessage[],
): ModelMessage[] {
  const last = messages.findLastIndex(({ role }) => role === 'user');

  return messages.flatMap((message, i): ModelMessage[] => {
    if (
      i > last ||
      message.role !== 'assistant' ||
      typeof message.content === 'string'
    )
      return [message];
    const content = message.content.filter(part => part.type !== 'reasoning');

    return content.length > 0 ? [{ ...message, content }] : [];
  });
}

export function toolPartValues(part: ToolUIPart | DynamicToolUIPart): {
  [ai.properties.toolName]: string;
  [ai.properties.toolId]: string;
  [ai.properties.toolInput]?: JSONValue;
  [ai.properties.toolOutput]?: JSONValue;
  [ai.properties.toolResultIsError]?: boolean;
} {
  return {
    [ai.properties.toolName]: getToolName(part),
    [ai.properties.toolId]: part.toolCallId,
    ...(part.input !== undefined
      ? { [ai.properties.toolInput]: part.input as JSONValue }
      : {}),
    ...(part.state === 'output-error'
      ? {
          [ai.properties.toolResultIsError]: true,
          [ai.properties.toolOutput]: part.errorText,
        }
      : part.output !== undefined
        ? { [ai.properties.toolOutput]: part.output as JSONValue }
        : {}),
  };
}

export function restoreToolPart(props: {
  toolName: string;
  toolId: string;
  toolInput?: JSONValue;
  toolOutput?: JSONValue;
  toolResultIsError?: boolean;
}): ToolUIPart {
  const base = {
    type: `tool-${props.toolName}` as const,
    toolCallId: props.toolId,
    input: props.toolInput,
  };

  if (props.toolResultIsError) {
    return {
      ...base,
      state: 'output-error',
      errorText:
        typeof props.toolOutput === 'string'
          ? props.toolOutput
          : 'Tool failed; no error details were recorded.',
    };
  }

  if (props.toolOutput !== undefined) {
    return { ...base, state: 'output-available', output: props.toolOutput };
  }

  return {
    ...base,
    state:
      props.toolInput === undefined ? 'input-streaming' : 'input-available',
  };
}
