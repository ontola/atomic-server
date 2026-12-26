// @vitest-environment jsdom
// @wc-ignore-file
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { core, dataBrowser, Resource, server, Store } from '@tomic/lib';
import { StoreContext } from '@tomic/react';
import { buildTheme, ThemeProvider } from '../../../../test/providers';
import { DialogGlobalContextProvider } from '@tomic/ui/components/Dialog/DialogGlobalContextProvider';
import { imageMimeTypes } from '../../../helpers/filetypes';
import { FilePickerDialog } from './FilePickerDialog';

const PHOTO = 'https://example.com/files/photo';
const ABOUT_PAGE = 'https://example.com/files/about-page';
const PROFILE = 'https://example.com/files/profile';

const fixture = vi.hoisted(() => ({ results: [] as string[] }));

vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useServerSearch: () => ({ results: fixture.results }),
}));
vi.mock('../../../views/File/FilePreviewThumbnail.js', () => ({
  FilePreviewThumbnail: () => null,
}));

beforeAll(() => {
  // jsdom has no modal dialogs.
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.open = true;
  };

  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.open = false;
  };

  window.matchMedia ??= (() => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
});

afterEach(cleanup);

async function file(subject: string, name: string, about?: string) {
  const resource = new Resource(subject);
  await resource.set(core.properties.isA, [server.classes.file], false);
  await resource.set(core.properties.name, name, false);
  await resource.set(server.properties.mimetype, 'image/png', false);

  if (about) await resource.set(dataBrowser.properties.about, about, false);

  resource.loading = false;

  return resource;
}

async function show(allowedMimes?: Set<string>) {
  const store = new Store({ serverUrl: 'https://example.com', connect: false });
  store.addResource(await file(PHOTO, 'Photo'));
  store.addResource(
    await file(ABOUT_PAGE, 'About a page', 'https://example.com/page'),
  );
  store.addResource(await file(PROFILE, 'Profile', 'did:ad:agent:abc'));
  fixture.results = [PHOTO, ABOUT_PAGE, PROFILE];
  const onResourcePicked = vi.fn();

  render(
    <StoreContext.Provider value={store}>
      <ThemeProvider theme={buildTheme()}>
        <DialogGlobalContextProvider>
          <FilePickerDialog
            show
            allowedMimes={allowedMimes}
            onResourcePicked={onResourcePicked}
            onNewFilePicked={vi.fn()}
          />
        </DialogGlobalContextProvider>
      </ThemeProvider>
    </StoreContext.Provider>,
  );
  await screen.findByText('Photo');

  return onResourcePicked;
}

const fileInput = () =>
  document.querySelector<HTMLInputElement>('input[type=file]')!;

describe('FilePickerDialog', () => {
  it('asks the device only for the allowed types', async () => {
    await show(imageMimeTypes);
    const types = fileInput().accept.split(',');
    expect(types).toEqual([...imageMimeTypes]);
    // The native app offers the photo library only when all are images.
    expect(types.every(type => type.startsWith('image/'))).toBe(true);
  });

  it('asks for any file when every type is allowed', async () => {
    await show();
    expect(fileInput().hasAttribute('accept')).toBe(false);
  });

  it('leaves profile pictures out of the files to pick', async () => {
    await show();
    expect(screen.getByText('About a page')).toBeTruthy();
    expect(screen.queryByText('Profile')).toBeNull();
  });

  it('shows a profile picture whose URL was entered', async () => {
    const onResourcePicked = await show();
    fireEvent.change(screen.getByRole('searchbox', { hidden: true }), {
      target: { value: PROFILE },
    });
    fireEvent.click(await screen.findByText('Profile'));
    await waitFor(() => expect(onResourcePicked).toHaveBeenCalledWith(PROFILE));
  });
});
