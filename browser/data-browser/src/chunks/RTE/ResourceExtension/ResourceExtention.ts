import { Extension, type Editor, type Range } from '@tiptap/react';
import { Suggestion, type SuggestionOptions } from '@tiptap/suggestion';
import type { Store } from '@tomic/react';
import type { SuggestionItem } from '../types';
import { getIconForClass } from '@tomic/resource-ui/helpers/iconMap';
import { PluginKey } from '@tiptap/pm/state';
import { placeCaretAfterSelectedNode } from './placeCaretAfterSelectedNode';
import {
  dismissableRenderer,
  SUGGESTION_PRIORITY,
} from '@tomic/resource-ui/chunks/RTE/SlashMenu/CommandsExtension';
import {
  findDriveMembers,
  findMentionSubjects,
  rankMentions,
} from '@tomic/resource-ui/helpers/mentionSearch';
import { FaUser } from 'react-icons/fa6';

const resourceSuggestionPluginKey = new PluginKey('resourceSuggestion');

export const ResourceCommands = Extension.create({
  name: 'resourceCommands',
  priority: SUGGESTION_PRIORITY,
  addOptions() {
    return {
      suggestion: {
        char: '@',
        // @ts-expect-error I'm not really sure how to type this.
        command: ({ editor, range, props }) => {
          props.command({ editor, range });
        },
      },
    };
  },
  addProseMirrorPlugins() {
    return [
      Suggestion({
        editor: this.editor,
        pluginKey: resourceSuggestionPluginKey,
        ...this.options.suggestion,
      }),
    ];
  },
});

export const buildResourceSuggestion = (
  container: HTMLElement,
  store: Store,
  drive: string,
  /** The resource being edited, left out of the suggestions. */
  currentSubject?: string,
): Partial<SuggestionOptions> => ({
  items: async ({ query }: { query: string }): Promise<SuggestionItem[]> => {
    // People first: the drive's members, then what search found. Mentioning
    // a person notifies them (the server's `mention` notification).
    const [members, results] = await Promise.all([
      findDriveMembers(store, drive, query, store.getAgent()?.subject),
      findMentionSubjects(store, drive, query, currentSubject),
    ]);

    const found = await Promise.all(results.map(x => store.getResource(x)));

    return rankMentions(members, found).map(({ resource: r, isPerson }) => ({
      title: r.title,
      id: r.subject,
      icon: isPerson ? FaUser : getIconForClass(r.getClasses()[0]),
      command: ({ editor, range }) => {
        const subject = r.subject;
        const isBlockContext = getIsBlockContext(editor, range);
        const command = editor.chain().focus().deleteRange(range);

        if (isBlockContext) {
          command
            .setResource({ subject })
            .command(({ tr }) => {
              placeCaretAfterSelectedNode(tr);

              return true;
            })
            .run();
        } else {
          command.setResourceInline({ subject }).insertContent(' ').run();
        }
      },
    }));
  },

  ...dismissableRenderer<SuggestionItem>(container),
});

const getIsBlockContext = (editor: Editor, range: Range) => {
  const { from } = range;

  // Resolve the position and the parent node
  const $pos = editor.state.doc.resolve(from);

  // Text offset tells us the distance to a previous node. This is 0 if there is no previous node meaning we are in a block context.
  return $pos.textOffset === 0;
};
