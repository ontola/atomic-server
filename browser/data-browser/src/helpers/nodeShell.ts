// @wc-ignore-file
// The assistant's scripts in the desktop app, which has no local database in
// the page: they run on the embedded node, through a Tauri command
// (`run_script` in `desktop/src/lib.rs`). See `planning/agent-shell.md`.
//
// The node is one server among others for the page. It can hold an old copy of
// a drive that the page shows from another server, so a script only gets the
// drives that are certainly shown from the node; it refuses anything else.
import { setShellRunner, withDeadline, type Store } from '@tomic/lib';
import { isDriveOnThisComputer } from './managed/desktopDrive';

/** How long a script waits for the places of the drives that are not open. */
const PLACES_DEADLINE_MS = 3000;

const ELSEWHERE =
  'Scripts cannot run in this drive in the desktop app: it is on another server, or the app could not check where it is. The copy on this computer may be old, so nothing was read or changed. The person can turn on the local database (Settings, Sync, Developer, Local database) to run scripts here.';

export function runScriptsOnNode(store: Store): void {
  setShellRunner(store, async ({ drives, drive, ...run }) => {
    if (!drive || !(await isDriveOnThisComputer(store, drive)))
      throw new Error(ELSEWHERE);

    const others = (drives ?? '').split(' ').filter(d => d && d !== drive);
    const here = await Promise.all(
      others.map(other =>
        withDeadline(
          isDriveOnThisComputer(store, other),
          PLACES_DEADLINE_MS,
          false,
        ),
      ),
    );
    // The open drive can have moved to its host while the others were checked.
    if (!(await isDriveOnThisComputer(store, drive)))
      throw new Error(ELSEWHERE);

    const { invoke } = await import('@tauri-apps/api/core');
    const ran = await invoke<{ output: string; commits: string[] }>(
      'run_script',
      {
        call: {
          ...run,
          drive,
          drives: [drive, ...others.filter((_, i) => here[i])],
        },
      },
    );

    const note = (text: string) => {
      if (ran.output && !ran.output.endsWith('\n')) ran.output += '\n';
      ran.output += `[${text}]\n`;
    };

    // `$DRIVES` holds fewer drives than the person has: say so.
    const left = here.filter(known => !known).length;
    if (left > 0 && /\bDRIVES\b|\btasks\b/.test(run.script))
      note(
        `${left} of the person's drives left out: on another server, or the app could not check where they are`,
      );
    if (ran.commits.length > 0 && !(await isDriveOnThisComputer(store, drive)))
      note(
        'The app moved this drive to its server while the script ran. The changes are in the copy on this computer, so check that they are in the drive too',
      );

    return JSON.stringify(ran);
  });
}
