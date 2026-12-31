// @vitest-environment jsdom
import { cleanup, render, renderHook } from '@testing-library/react';
import { Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import type { Resource } from '@tomic/react';
import { isItem } from '@tomic/resource-ui/components/Dropdown/index';
import { TiptapContext } from '@tomic/resource-ui/chunks/RTE/TiptapContext';
import type { AIMessageContext } from '@chunks/AI/types';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EditorContextMenu, useEditorMenuItems } from './EditorContextMenu';
import type { EditorTarget } from './editorTarget';

const DOC = 'did:ad:doc';

const app = vi.hoisted(() => ({
  agent: undefined as { subject: string } | undefined,
  enableAI: true,
  embedded: false,
  context: [] as AIMessageContext[],
  setAIOpen: vi.fn(),
  setPanelOpen: vi.fn(),
  addToDraft: vi.fn(),
}));

vi.mock('@tomic/react', async original => ({
  ...(await original<typeof import('@tomic/react')>()),
  useStore: () => ({}),
  useCurrentAgent: () => [app.agent],
}));
vi.mock('@components/AI/AISettingsContext', () => ({
  useAISettings: () => ({ enableAI: app.enableAI }),
}));
vi.mock('@components/AI/AISidebarContext', () => ({
  newContextItem: (item: object) => ({ ...item, id: 'new' }),
  useAISidebar: () => ({
    setIsOpen: app.setAIOpen,
    setContextItems: (
      update: (items: AIMessageContext[]) => AIMessageContext[],
    ) => {
      app.context = update(app.context);
    },
  }),
}));
vi.mock('@components/RightPanel/RightPanelContext', () => ({
  useRightPanel: () => ({ setPanelOpen: app.setPanelOpen }),
}));
vi.mock('@components/CommentsPanel/CommentsPanelContainer', () => ({
  commentDraftKey: (agent: string, subject: string) => `${agent} ${subject}`,
}));
vi.mock('../../views/ChatRoom/ChatRoomView', () => ({
  addToDraft: app.addToDraft,
}));
vi.mock('../../helpers/embedMode', () => ({ isEmbedded: () => app.embedded }));
vi.mock('../../helpers/useCurrentSubject', () => ({
  useCurrentSubject: () => [DOC],
}));
vi.mock('../../hooks/useNavigateWithTransition', () => ({
  useNavigateWithTransition: () => vi.fn(),
}));

beforeEach(() => {
  app.agent = { subject: 'did:ad:agent:me' };
  app.enableAI = true;
  app.embedded = false;
  app.context = [];
});
afterEach(cleanup);

const line: EditorTarget = {
  hasSelection: false,
  text: 'A line',
  canLink: true,
  newTasks: 1,
  canAssign: true,
};

function menu(target: Partial<EditorTarget> = {}, canWrite = true) {
  const { result } = renderHook(
    () =>
      useEditorMenuItems(
        { ...line, ...target },
        { subject: DOC } as Resource,
        canWrite,
        vi.fn(),
      ),
    {
      wrapper: ({ children }) => (
        <TiptapContext value={{} as never}>{children}</TiptapContext>
      ),
    },
  );
  const items = result.current.filter(isItem);

  return {
    ids: items.map(({ id }) => id).join(' '),
    item: (id: string) => items.find(other => other.id === id)!,
  };
}

const link = { href: 'https://example.com' };
const selection = { hasSelection: true };

it.each<[string, Partial<EditorTarget>, boolean, string]>([
  ['a line', {}, true, 'paste paste-plain ask-ai comment create-task assign'],
  [
    'a selection',
    selection,
    true,
    'cut copy paste paste-plain delete ask-ai comment create-task assign add-link clear-formatting',
  ],
  [
    'several lines',
    { ...selection, newTasks: 3, canAssign: false },
    true,
    'cut copy paste paste-plain delete ask-ai comment create-task add-link clear-formatting',
  ],
  [
    'a line with a task',
    { newTasks: 0, task: 'did:ad:t' },
    true,
    'paste paste-plain ask-ai comment open-task assign',
  ],
  [
    'code or a table',
    { newTasks: 0, canAssign: false },
    true,
    'paste paste-plain ask-ai comment',
  ],
  [
    'a link',
    link,
    true,
    'paste paste-plain ask-ai comment create-task assign open-link copy-link edit-link remove-link',
  ],
  [
    'a link that must not be opened',
    { href: 'javascript:alert(1)' },
    false,
    'ask-ai comment copy-link',
  ],
  [
    'a link that may only be read',
    { ...selection, ...link },
    false,
    'copy ask-ai comment open-link copy-link',
  ],
])('shows what can be done with %s', (_name, target, canWrite, ids) => {
  expect(menu(target, canWrite).ids).toBe(ids);
});

it('leaves out what is not there: AI, an account, panels', () => {
  app.enableAI = false;
  expect(menu().ids).toBe('paste paste-plain comment create-task assign');
  app.agent = undefined;
  expect(menu().ids).toBe('paste paste-plain');
  app.agent = { subject: 'did:ad:agent:me' };
  app.enableAI = true;
  app.embedded = true;
  expect(menu().ids).toBe('paste paste-plain create-task assign');
});

it('counts the tasks it makes of several lines', () => {
  expect(menu().item('create-task').label).toBe('Create task');
  expect(menu({ newTasks: 3 }).item('create-task').label).toBe(
    'Create 3 tasks',
  );
});

it('attaches the document once, and every quote, to the open chat', () => {
  menu({ text: 'First' }).item('ask-ai').onClick();
  menu({ text: 'Second' }).item('ask-ai').onClick();
  expect(app.context).toMatchObject([
    { type: 'quote', subject: DOC, text: 'First' },
    { type: 'atomic-resource', subject: DOC },
    { type: 'quote', subject: DOC, text: 'Second' },
  ]);
  expect(app.setAIOpen).toHaveBeenCalledWith(true);
});

it('quotes the text in the comment box, line by line', () => {
  menu({ text: 'One\nTwo' }).item('comment').onClick();
  expect(app.addToDraft).toHaveBeenCalledWith(
    `did:ad:agent:me ${DOC}`,
    '> One  \n> Two\n\n',
  );
  expect(app.setPanelOpen).toHaveBeenCalledWith('comments', true, undefined);
});

// TipTap destroys an editor whose first render takes longer than a moment,
// while React is still rendering what is in it. The React Compiler reads
// `editor.commands` during render when a callback mentions it, and that getter
// throws by then. Vitest compiles this folder, so this fails as the app did.
it('renders with an editor that was destroyed during the render', () => {
  const editor = new Editor({ extensions: [StarterKit] });
  editor.destroy();
  expect(() => editor.commands).toThrow();

  expect(() =>
    render(
      <TiptapContext value={editor}>
        <EditorContextMenu
          menu={undefined}
          onClose={vi.fn()}
          resource={{ subject: DOC } as Resource}
          canWrite
        />
      </TiptapContext>,
    ),
  ).not.toThrow();
});
