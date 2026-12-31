// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { core, Store, StoreContext } from '@tomic/react';
import {
  buildTheme,
  ThemeProvider,
} from '../../../../resource-ui/test/providers';
import { PanelFailures, usePanelFailures } from './PanelFailures';

const HOME = 'https://home.example.com';
const PRIVATE_DRIVE = 'atomic:private-drive';
const CHATS = ['atomic:one', 'atomic:two', 'atomic:three'];

afterEach(cleanup);

function List() {
  const failures = usePanelFailures(CHATS, PRIVATE_DRIVE);

  return (
    <>
      <ul>
        {CHATS.filter(s => !failures.failed.includes(s)).map(s => (
          <li key={s}>{s}</li>
        ))}
      </ul>
      <PanelFailures {...failures} />
    </>
  );
}

it('counts what failed in one line and retries it at the server of the drive', async () => {
  const store = new Store({
    serverUrl: 'https://team.example.com',
    connect: false,
    requireOnlineWrites: true,
  });
  store.setServerConnected(true);
  store.setDriveServerResolver(drive =>
    drive === PRIVATE_DRIVE ? HOME : undefined,
  );
  const known = new Set([CHATS[0]]);
  let answer: Promise<void> | undefined;
  store.injectFetch(async input => {
    const url = new URL(String(input));
    const subject = url.searchParams.get('subject')!;
    if (url.origin === HOME) await answer;
    if (url.origin !== HOME && !known.has(subject))
      return new Response('Resource not found', { status: 404 });

    return Response.json({ '@id': subject, [core.properties.name]: subject });
  });
  const counts: string[] = [];
  const observer = new MutationObserver(() => {
    const text = screen.queryByRole('status')?.textContent;
    if (text && text !== counts.at(-1)) counts.push(text);
  });
  observer.observe(document.body, { childList: true, subtree: true });
  render(
    <StoreContext.Provider value={store}>
      <ThemeProvider theme={buildTheme()}>
        <List />
      </ThemeProvider>
    </StoreContext.Provider>,
  );
  const rows = () => screen.queryAllByRole('listitem').map(r => r.textContent);

  const line = await screen.findByRole('status');
  expect(line.textContent).toContain('2 items could not be loaded');
  expect(rows()).toEqual([CHATS[0]]);
  expect(counts).toHaveLength(1);

  let release!: () => void;
  answer = new Promise(resolve => (release = resolve));
  const retry = screen.getByRole('button', { name: 'Retry' });
  fireEvent.click(retry);
  // No rows jump in and out while the answers are awaited.
  await waitFor(() => expect(retry).toHaveProperty('disabled', true));
  expect(rows()).toEqual([CHATS[0]]);

  release();
  await waitFor(() => expect(rows()).toEqual(CHATS));
  expect(screen.queryByRole('status')).toBeNull();
});
