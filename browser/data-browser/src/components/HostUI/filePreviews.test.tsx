// @vitest-environment jsdom
// @wc-ignore-file
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { createRef, useImperativeHandle } from 'react';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import {
  BLOB,
  CHUNKS,
  core,
  Datatype,
  hexToBytes,
  Resource,
  server,
  Store,
  StoreContext,
} from '@tomic/react';
import { DialogGlobalContextProvider } from '@tomic/ui/components/Dialog/DialogGlobalContextProvider';
import { AppReads, readConsent } from '@chunks/AppPage/appReads';
import {
  buildTheme,
  ThemeProvider,
} from '../../../../resource-ui/test/providers';
import { useHostUI, type UIRequest } from './hostUI';

const fixture = vi.hoisted(() => ({ files: [] as string[] }));

vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useServerSearch: () => ({ results: fixture.files }),
}));
vi.mock('@tomic/resource-ui/ResourceUIHost', async importOriginal => ({
  ...(await importOriginal<
    typeof import('@tomic/resource-ui/ResourceUIHost')
  >()),
  useResourceNavigation: () => ({ constructOpenURL: (s: string) => s }),
  useNavigateWithTransition: () => () => undefined,
  useSettings: () => ({ drive: 'atomic:drive' }),
}));
vi.mock('@components/LocaleContext', () => ({
  useLocale: () => ({ locale: 'en' }),
}));
vi.mock('@hooks/useNavigateWithTransition', () => ({
  useNavigateWithTransition: () => vi.fn(),
}));
vi.mock('@components/Share/ShareDialog', () => ({
  OpenShareDialog: () => null,
}));

const { isA, parent, write, name, shortname, datatype, classtype } =
  core.properties;
const { downloadUrl, mimetype, filesize } = server.properties;
const ME = `atomic:agent:${'A'.repeat(43)}`;
const DRIVE = 'atomic:drive';
const APP = 'atomic:app';
const CLASS = 'atomic:class';
const PHOTO = 'atomic:photo';
const FILE = 'atomic:file';
const FILE_2 = 'atomic:file2';
const OWN = 'http://localhost:9883';
const OTHER = 'https://files.example.com';
const HASH = 'a'.repeat(64);
const PART = 'b'.repeat(64);
const PLACEHOLDER = 'This file is on another server';

let store: Store;
let fetched: ReturnType<typeof vi.fn>;

function add(subject: string, values: Record<string, unknown>) {
  const resource = new Resource(subject);
  resource.applyHydratedValues(Object.entries(values) as never);
  resource.loading = false;
  store.addResource(resource, { skipCommitCompare: true });
}

/** A File as an app can save it: with an address of its own choice. */
function addFile(address: string, more: object = {}, subject = FILE) {
  add(subject, {
    [parent]: APP,
    [isA]: [server.classes.file],
    [name]: subject === FILE ? 'Holiday' : 'Second',
    [mimetype]: 'image/png',
    [filesize]: 10,
    [downloadUrl]: address,
    ...more,
  });
  fixture.files.push(subject);
}

/** The host UI of an app, or of a packaged view when nothing is asked. */
function open(request: UIRequest, { asks = true, allowed = [OTHER] } = {}) {
  const post = vi.fn();
  const place = { app: APP, drive: DRIVE };
  const contacts = new AppReads(
    store,
    place,
    async () => undefined,
    readConsent(
      () => [],
      async () => false,
      {
        granted: () => allowed,
        ask: async () => {
          throw new Error('A preview is no question');
        },
      },
    ),
  );
  const host = createRef<ReturnType<typeof useHostUI>['handle']>();

  function Host() {
    const frame = { current: null };
    const ui = useHostUI({
      writeRoot: APP,
      appTitle: 'App',
      mayWriteUnder: async () => true,
      requireRead: async () => undefined,
      contacts: asks ? contacts : undefined,
      frame,
    });
    useImperativeHandle(host, () => ui.handle);

    return ui.element;
  }

  render(
    <StoreContext.Provider value={store}>
      <ThemeProvider theme={buildTheme()}>
        <DialogGlobalContextProvider>
          <Host />
        </DialogGlobalContextProvider>
      </ThemeProvider>
    </StoreContext.Provider>,
  );
  host.current!(request, post);

  return post;
}

/** The hosts that the page loads something from. */
const loaded = () => [
  ...new Set([
    ...[...document.querySelectorAll('img, source')].flatMap(each =>
      [each.getAttribute('src'), each.getAttribute('srcset')?.split(' ')[0]]
        .filter(address => !!address)
        .map(address => new URL(address!, document.baseURI).origin),
    ),
    ...fetched.mock.calls.map(([address]) => new URL(String(address)).origin),
  ]),
];

const settle = () => new Promise(resolve => setTimeout(resolve, 50));
const pickFile = { id: 1, op: 'pickFile' };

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

beforeEach(() => {
  fixture.files = [];
  fetched = vi.fn(async () => new Response('![a](https://two.example.com/a)'));
  vi.stubGlobal('fetch', fetched);
  store = new Store({ serverUrl: OWN, connect: false });
  vi.spyOn(store, 'getAgent').mockReturnValue({ subject: ME } as never);
  add(DRIVE, { [isA]: [server.classes.drive], [write]: [ME] });
  add(APP, { [parent]: DRIVE, [write]: [ME] });
  add(PHOTO, {
    [isA]: [core.classes.property],
    [shortname]: 'photo',
    [name]: 'Photo',
    [core.properties.description]: 'A photo',
    [datatype]: Datatype.ATOMIC_URL,
    [classtype]: server.classes.file,
  });
  add(CLASS, {
    [isA]: [core.classes.class],
    [shortname]: 'trip',
    [name]: 'Trip',
    [core.properties.requires]: [PHOTO],
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the files an app lets the person pick from', () => {
  it.each([
    ['a picture', 'image/png', '/a.png'],
    ['a picture of another type', 'image/svg+xml', '/a.svg'],
    ['a picture with its type in capitals', 'IMAGE/PNG', '/a.png'],
    ['a text', 'text/plain', '/a.txt'],
    // Looked for on the person's own server too, after asking this one.
    ['an uploaded file', 'application/zip', `/download/files/${HASH}`],
  ])(
    'shows no preview of %s on another server, and lets it be picked',
    async (_, type, path) => {
      addFile(OTHER + path, { [mimetype]: type });
      const post = open(pickFile, { allowed: [] });
      await screen.findByText('Holiday');
      await settle();
      expect(loaded()).toEqual([]);
      expect(screen.getByText(PLACEHOLDER)).toBeTruthy();

      fireEvent.click(screen.getByText('Holiday'));
      await waitFor(() =>
        expect(post).toHaveBeenCalledWith({ id: 1, result: FILE }),
      );
    },
  );

  it('loads nothing before that is decided', async () => {
    let answer = (_: null) => {};
    vi.spyOn(store, 'getClientDb').mockReturnValue({
      getBlob: () => new Promise<null>(resolve => (answer = resolve)),
    } as never);
    addFile(`${OTHER}/a.png`, { [BLOB]: `atomic:blob:${HASH}` });
    open(pickFile, { allowed: [] });
    await screen.findByText('Holiday');
    await settle();
    expect(loaded()).toEqual([]);
    expect(screen.queryByText(PLACEHOLDER)).toBeNull();
    answer(null);
    await screen.findByText(PLACEHOLDER);
    expect(loaded()).toEqual([]);
  });

  it('decides again when the address of the file changes', async () => {
    addFile(`${OWN}/download/files/${HASH}`);
    open(pickFile, { allowed: [] });
    await waitFor(() => expect(loaded()).toEqual([OWN]));
    await store
      .getResourceLoading(FILE)
      .set(downloadUrl, `${OTHER}/a.png`, false);
    await screen.findByText(PLACEHOLDER);
    expect(loaded()).toEqual([]);
  });

  it.each([
    ['of the own server', `${OWN}/a.png`, OWN, []],
    ['of a server that is allowed', `${OTHER}/a.png`, OTHER, [OTHER]],
  ])('shows the preview %s', async (_, address, origin, allowed) => {
    addFile(address);
    open(pickFile, { allowed });
    await waitFor(() => expect(loaded()).toEqual([origin]));
    expect(screen.queryByText(PLACEHOLDER)).toBeNull();
  });

  it('shows the preview of a file that is on this device, also in chunks', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:here');
    vi.spyOn(store, 'getClientDb').mockReturnValue({
      getBlob: async (hash: Uint8Array) =>
        hash[0] === hexToBytes(PART)[0] ? new Uint8Array([1]) : null,
      blake3Hash: async () => hexToBytes(HASH),
    } as never);
    addFile(`${OTHER}/download/files/${HASH}`, {
      [BLOB]: `atomic:blob:${HASH}`,
      [CHUNKS]: [`atomic:blob:${PART}`],
    });
    open(pickFile, { allowed: [] });
    await waitFor(() =>
      expect(document.querySelector('img')?.src).toBe('blob:here'),
    );
    expect(fetched).not.toHaveBeenCalled();
  });

  it('shows a picture in a Markdown file as its address', async () => {
    addFile(`${OWN}/a.md`, { [mimetype]: 'text/markdown' });
    open(pickFile, { allowed: [] });
    expect(await screen.findByText('https://two.example.com/a')).toBeTruthy();
    expect(loaded()).toEqual([OWN]);
  });

  it('shows every preview in a packaged view', async () => {
    addFile(`${OTHER}/a.png`);
    open(pickFile, { asks: false });
    await waitFor(() => expect(loaded()).toEqual([OTHER]));
  });
});

describe('a form that an app opens', () => {
  const form = { id: 1, op: 'form', class: CLASS, propVals: {} };

  const pickIn = async (options: Parameters<typeof open>[1]) => {
    addFile(`${OTHER}/a.png`);
    addFile(`${OTHER}/b.png`, {}, FILE_2);
    const draft = new Resource('atomic:draft', true);
    await draft.set(isA, [CLASS], false);
    await draft.set(parent, APP, false);
    store.addResource(draft);
    vi.spyOn(store, 'newResource').mockResolvedValue(draft as never);
    open(form, options);
    fireEvent.click(await screen.findByText('Select File'));
    await screen.findByText('Second');
    await settle();
  };

  it('shows no preview of a file on another server, also once it is picked', async () => {
    await pickIn({ allowed: [] });
    expect(loaded()).toEqual([]);
    expect(screen.getAllByText(PLACEHOLDER)).toHaveLength(2);

    fireEvent.click(screen.getByText('Holiday'));
    await screen.findByLabelText('Holiday preview');
    await settle();
    expect(screen.getByLabelText('Holiday preview').textContent).toBe(
      PLACEHOLDER,
    );
    expect(loaded()).toEqual([]);
  });

  it('shows the previews in a packaged view', async () => {
    await pickIn({ asks: false });
    expect(loaded()).toEqual([OTHER]);
  });
});
