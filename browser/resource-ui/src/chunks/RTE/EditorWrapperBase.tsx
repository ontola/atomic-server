import { resourceTheme } from '../../theme.js';
import { styled } from 'styled-components';
import { checkboxStyles } from '@tomic/ui/components/forms/Checkbox';

export const EditorWrapperBase = styled.div<{ hideEditor: boolean }>`
  position: relative;
  background-color: ${p => resourceTheme(p.theme).colors.bg};

  &:not(:focus-within) {
    & .tiptap p.is-editor-empty:first-child::before {
      color: ${p => resourceTheme(p.theme).colors.textLight};
      content: attr(data-placeholder);
      float: left;
      height: 0;
      pointer-events: none;
    }
  }

  & .tiptap {
    :first-child {
      margin-top: 0;
    }
    /* As in Tiptap's own style tag, which all editors share: an editor that
     * closes just before another is in the page takes that tag away. Without
     * this, several spaces in a row then show as one. */
    white-space: break-spaces;
    word-wrap: break-word;
    display: ${p => (p.hideEditor ? 'none' : 'block')};
    outline: none;
    caret-color: ${p => resourceTheme(p.theme).colors.text};
    width: min(100%, 75ch);

    .tiptap-image {
      max-width: 100%;
      height: auto;
    }

    /* Remote-peer caret + name label. The Loro ProseMirror plugin (replacing
     * the old TipTap Collaboration / Yjs setup) emits a wrapping span with
     * class \`ProseMirror-loro-cursor\` and an inline \`border-color\` set to the
     * peer's color — but without \`border-style\` / \`border-width\` the caret
     * is invisible. The inner \`<div>\` carries the peer's name with an inline
     * \`background-color\`, and needs positioning to float above the caret.
     * \`.loro-selection\` highlights the peer's text selection range. */
    .ProseMirror-loro-cursor {
      border-left-style: solid;
      border-right-style: solid;
      border-left-width: 1px;
      border-right-width: 1px;
      margin-left: -1px;
      margin-right: -1px;
      pointer-events: none;
      position: relative;
      word-break: normal;

      > div {
        position: absolute;
        top: -1.4em;
        left: -1px;
        border-radius: 3px 3px 3px 0;
        color: #0d0d0d;
        font-size: 12px;
        font-style: normal;
        font-weight: 600;
        line-height: normal;
        padding: 0.1rem 0.3rem;
        user-select: none;
        white-space: nowrap;
        pointer-events: none;
      }
    }

    .loro-selection {
      /* Plugin sets a hardcoded yellow background inline; allow the caret
       * color to bleed through a touch on top so the selection feels
       * peer-attached. */
      mix-blend-mode: multiply;
    }

    pre {
      padding: 0.75rem 1rem;
      background-color: ${p => resourceTheme(p.theme).colors.bg1};
      border-radius: ${p => resourceTheme(p.theme).radius};
      font-family: monospace;

      code {
        white-space: pre;
        color: inherit;
        padding: 0;
        background: none;
        font-size: 0.8rem;
      }
    }

    blockquote {
      margin-inline-start: 0;
      border-inline-start: 3px solid
        ${p => resourceTheme(p.theme).colors.textLight2};
      color: ${p => resourceTheme(p.theme).colors.textLight};
      padding-inline-start: 1rem;
    }

    /* List styles. The app's global \`ul li\` rule (a 2rem margin on top of
     * the list's padding, and a gap below every item) is for app chrome; a
     * document's lists sit closer to the text. The marker hangs in the
     * padding, so 1.25em puts the item text just past the bullet. */
    ul,
    ol {
      margin-top: 0;
      padding: 0;
      padding-inline-start: 1.25em;
      li {
        margin-left: 0;
        margin-bottom: 0;
      }
      li p {
        margin-top: 0.25em;
        margin-bottom: 0.25em;
      }
      /* A nested list ends with its parent item, not with a paragraph gap. */
      ul,
      ol {
        margin-bottom: 0;
      }
    }
    /* Room for two-digit numbers. */
    ol {
      padding-inline-start: 1.6em;
    }
    /* Two bullet lists right after each other read as one list. Editing no
     * longer makes these, but older documents can have them. */
    ul:not([data-type='taskList']):has(+ ul:not([data-type='taskList'])) {
      margin-bottom: 0;
    }
    /* Task list specific styles */
    ul[data-type='taskList'] {
      list-style: none;
      margin-left: 0;
      padding: 0;

      li {
        align-items: flex-start;
        display: flex;

        > label {
          /* As tall as the first line of text. */
          display: flex;
          align-items: center;
          flex: 0 0 auto;
          height: 1lh;
          margin-right: 0.5rem;
          user-select: none;
        }

        > div {
          flex: 1 1 auto;
        }
      }

      input[type='checkbox'] {
        ${checkboxStyles(true)}
      }

      /* No hover or press where the item can't be checked. */
      &:is([contenteditable='false'] *) input[type='checkbox'] {
        pointer-events: none;
      }

      ul[data-type='taskList'] {
        margin: 0;
      }
    }
    table {
      border-collapse: collapse;
      td,
      th {
        border: 1px solid ${p => resourceTheme(p.theme).colors.bg2};
        padding: ${p => resourceTheme(p.theme).size(2)};
      }
    }
  }
`;
