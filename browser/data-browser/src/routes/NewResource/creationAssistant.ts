// @wc-ignore-file
import type { AIAsk } from '../../components/AI/AISidebarContext';

export function creationAssistantAsk(request: string, parent: string): AIAsk {
  return {
    prompt: `${request.trim()}\n\nCreate this inside the attached parent resource. Reuse suitable existing templates and schema properties where possible. Ask about missing requirements before creating anything that depends on them.`,
    context: [
      { type: 'atomic-resource', subject: parent, id: crypto.randomUUID() },
    ],
  };
}

/** What "Ask AI" on an empty drive asks: the assistant finds out what for. */
export const SET_UP_DRIVE_PROMPT =
  'I want to set up this empty drive. Ask me what I will use it for, then propose the tables, documents and apps to make.';
