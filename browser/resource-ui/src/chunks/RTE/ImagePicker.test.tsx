// @vitest-environment jsdom
// @wc-ignore-file
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { Store, StoreContext } from '@tomic/react';
import { EditorContent, useEditor } from '@tiptap/react';
import { StarterKit } from '@tiptap/starter-kit';
import { afterEach, expect, it, vi } from 'vitest';
import { buildTheme, ThemeProvider } from '../../../test/providers';
import {
  MayLoadFileContext,
  type MayLoadFile,
} from '../../views/File/MayLoadFileContext';
import { ExtendedImage } from './ImagePicker';

const ADDRESS = 'https://files.example.com/a.png';
const PLACEHOLDER = 'This file is on another server';

afterEach(cleanup);

function Editor() {
  const editor = useEditor({
    extensions: [StarterKit, ExtendedImage],
    content: `<img src="${ADDRESS}">`,
  });

  return <EditorContent editor={editor} />;
}

const show = (mayLoad?: MayLoadFile) =>
  render(
    <StoreContext.Provider value={new Store({ connect: false })}>
      <ThemeProvider theme={buildTheme()}>
        <MayLoadFileContext value={mayLoad}>
          <Editor />
        </MayLoadFileContext>
      </ThemeProvider>
    </StoreContext.Provider>,
  );

const picture = () => document.querySelector('img[src]:not([src=""])');

it('shows a picture in the editor when it may be loaded', async () => {
  let answer = (_: boolean) => {};
  const mayLoad = vi.fn(() => new Promise<boolean>(done => (answer = done)));
  show(mayLoad);
  await waitFor(() => expect(mayLoad).toHaveBeenCalled());
  expect(picture()).toBeNull();
  answer(true);
  await waitFor(() => expect(picture()?.getAttribute('src')).toBe(ADDRESS));
});

it('shows a placeholder when it may not', async () => {
  show(async () => false);
  await screen.findByText(PLACEHOLDER);
  expect(picture()).toBeNull();
});

it('shows every picture where nothing is asked', async () => {
  show();
  await waitFor(() => expect(picture()?.getAttribute('src')).toBe(ADDRESS));
});
