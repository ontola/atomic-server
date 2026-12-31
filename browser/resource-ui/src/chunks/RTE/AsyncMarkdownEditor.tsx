import { EditorContent, useEditor } from '@tiptap/react';
import { Placeholder } from '@tiptap/extension-placeholder';
import { EditorEvents } from './EditorEvents.js';
import { FaCode } from 'react-icons/fa6';
import { useCallback, useState } from 'react';
import { BubbleMenu } from './BubbleMenu.js';
import { TiptapContextProvider } from './TiptapContext.js';
import {
  SlashCommands,
  buildSuggestion,
} from './SlashMenu/CommandsExtension.js';
import { markdownExtensions } from './markdownExtensions.js';
import { usePopoverContainer } from '@tomic/ui/components/Popover';
import {
  StyledEditorWrapper,
  RawEditor,
  FloatingCodeButton,
} from './sharedEditorStyles.js';
import { FloatingHint } from './FloatingHint.js';
import { settleOnMount } from './settleOnMount.js';

export type AsyncMarkdownEditorProps = {
  placeholder?: string;
  initialContent?: string;
  autoFocus?: boolean;
  onChange?: (content: string) => void;
  id?: string;
  labelId?: string;
  onBlur?: () => void;
};

export default function AsyncMarkdownEditor({
  placeholder,
  initialContent,
  autoFocus,
  id,
  labelId,
  onChange,
  onBlur,
}: AsyncMarkdownEditorProps): React.JSX.Element {
  const container = usePopoverContainer() ?? document.body;

  const [extensions] = useState(() => [
    ...markdownExtensions(),
    Placeholder.configure({
      placeholder: placeholder ?? 'Start typing...',
    }),
    SlashCommands.configure({
      suggestion: buildSuggestion(container),
    }),
  ]);

  const [markdown, setMarkdown] = useState(initialContent ?? '');
  const [codeMode, setCodeMode] = useState(false);

  const editor = useEditor({
    extensions,
    content: markdown,
    contentType: 'markdown',
    onBlur,
    autofocus: !!autoFocus,
    onMount: settleOnMount,
    editorProps: {
      attributes: {
        ...(id && { id }),
        ...(labelId && { 'aria-labelledby': labelId }),
        'data-testid': 'markdown-editor',
      },
    },
  });

  const handleChange = useCallback(() => {
    const value = editor.getMarkdown();

    setMarkdown(value);
    onChange?.(value);
  }, [onChange, editor]);

  const handleRawChange = useCallback(
    (val: string) => {
      setMarkdown(val);
      onChange?.(val);
    },
    [onChange],
  );

  const handleCodeModeChange = (enable: boolean) => {
    setCodeMode(enable);

    if (!enable) {
      editor?.commands.setContent(markdown, { contentType: 'markdown' });
    }
  };

  return (
    <TiptapContextProvider editor={editor}>
      <StyledEditorWrapper hideEditor={codeMode}>
        {codeMode && (
          <RawEditor
            placeholder={placeholder ?? 'Start typing...'}
            onChange={e => handleRawChange(e.target.value)}
            value={markdown}
          />
        )}
        <EditorContent key='rich-editor' editor={editor}>
          <FloatingHint editor={editor}>
            Type &apos;/&apos; for options
          </FloatingHint>
          <BubbleMenu />
          <EditorEvents onChange={handleChange} />
        </EditorContent>
        <FloatingCodeButton
          type='button'
          $active={codeMode}
          title='Edit raw markdown'
          onClick={() => handleCodeModeChange(!codeMode)}
        >
          <FaCode />
        </FloatingCodeButton>
      </StyledEditorWrapper>
    </TiptapContextProvider>
  );
}
