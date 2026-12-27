import * as React from 'react';
import { useEffect, useState } from 'react';
import { styled } from 'styled-components';
import toast from 'react-hot-toast';
import { FaTriangleExclamation } from 'react-icons/fa6';
import { useCurrentAgent, useResource, useStore } from '@tomic/react';
import { Button } from '@tomic/ui/components/Button';
import { Column, Row } from '@tomic/ui/components/Row';
import { formatTimeAgo } from '@tomic/resource-ui/helpers/formatTimeAgo';
import {
  chooseBackupFolder,
  getFolderBackup,
  includeInFolderBackup,
  onFolderBackupChanged,
  openFolderBackup,
  restoreFolderBackup,
  runFolderBackup,
  stopFolderBackup,
  type BackedUpDrive,
  type BackupProblem,
  type FolderBackupContents,
  type FolderBackupStatus,
  type RestoredDrive,
} from '../../helpers/folderBackup';
import { SettingCheckbox } from './SettingCheckbox';

function problemText(problem: BackupProblem): string {
  switch (problem.kind) {
    case 'not-here':
      return 'This drive is not on this computer.';
    case 'unsupported':
      return 'This drive belongs to a web address and cannot be backed up.';
    case 'host-unreachable':
      return 'Its server could not be reached, so the newest changes may be missing.';
    case 'files-missing':
      return problem.names.length < problem.count
        ? `${problem.count} files could not be found, such as: ${problem.names.join(', ')}`
        : `Files that could not be found: ${problem.names.join(', ')}`;
    case 'too-large':
      return 'This drive is too large to back up.';
    case 'newer-version':
      return 'A newer version of Atomic made the backup of this drive. Update this app to go on with it.';
    case 'unreadable':
      return 'Part of the backup could not be read.';
    case 'failed':
      return `The backup failed: ${problem.detail}`;
  }
}

function backedUpText(at: number | null): string {
  const ago = at === null ? undefined : formatTimeAgo(new Date(at));

  return ago ? `Backed up ${ago}` : 'Not backed up yet';
}

/** What a folder knows of a drive's age: when it last stored a change. */
function lastChangeText(at: number | null): string | undefined {
  const ago = at === null ? undefined : formatTimeAgo(new Date(at));

  return ago && `Last change ${ago}`;
}

function Problems({ problems }: { problems: BackupProblem[] }) {
  return problems.map(problem => (
    <Problem key={problem.kind}>
      <FaTriangleExclamation aria-hidden /> {problemText(problem)}
    </Problem>
  ));
}

/** The node has no name for a drive that is not on this computer. */
function DriveName({ drive }: { drive: { subject: string; name: string } }) {
  return drive.name || <FetchedName subject={drive.subject} />;
}

function FetchedName({ subject }: { subject: string }) {
  const resource = useResource(subject);

  return resource.isReady() && !resource.error
    ? resource.title
    : 'Unknown drive';
}

function DriveRow({
  drive,
  disabled,
  onChange,
}: {
  drive: BackedUpDrive;
  disabled: boolean;
  onChange: (included: boolean) => void;
}) {
  return (
    <div>
      <SettingCheckbox
        checked={drive.included}
        onChange={onChange}
        disabled={disabled}
        hint={
          drive.included ? backedUpText(drive.report.lastBackup) : undefined
        }
      >
        <DriveName drive={drive} />
      </SettingCheckbox>
      {drive.included && (
        <UnderCheckbox>
          <Problems problems={drive.report.problems} />
        </UnderCheckbox>
      )}
    </div>
  );
}

/** Why nothing of `drive` could be restored. */
function failedDetail(drive: RestoredDrive): string | undefined {
  for (const problem of drive.problems) {
    if (problem.kind === 'failed') return problem.detail;
  }
}

/** What is in the folder that was opened, and what came of restoring it. */
function Restore({
  contents,
  busy,
  onRestore,
  onClose,
}: {
  contents: FolderBackupContents;
  busy: boolean;
  onRestore: (drives: string[]) => Promise<RestoredDrive[] | undefined>;
  onClose: () => void;
}) {
  const [skipped, setSkipped] = useState<string[]>([]);
  const [restored, setRestored] = useState<RestoredDrive[]>();
  const chosen = contents.drives
    .map(drive => drive.subject)
    .filter(subject => !skipped.includes(subject));

  if (restored) {
    const failed = restored.filter(failedDetail);
    const back = restored.filter(drive => !failed.includes(drive));

    return (
      <Column gap='0.75rem'>
        {back.length > 0 && (
          <div role='status'>
            <p>These drives are back on this computer:</p>
            {back.map(drive => (
              <div key={drive.subject}>
                {drive.name}
                <Problems problems={drive.problems} />
              </div>
            ))}
          </div>
        )}
        {failed.length > 0 && (
          <div role='alert'>
            <Problem>
              <FaTriangleExclamation aria-hidden /> These drives could not be
              restored:
            </Problem>
            {failed.map(drive => (
              <div key={drive.subject}>
                {drive.name}
                <Detail>{failedDetail(drive)}</Detail>
              </div>
            ))}
          </div>
        )}
        <Row>
          <Button onClick={onClose}>Done</Button>
        </Row>
      </Column>
    );
  }

  if (contents.drives.length === 0) {
    return (
      <Column gap='0.75rem'>
        <p role='status'>
          {contents.newerVersion > 0
            ? 'This backup was made by a newer version of Atomic. Update this app to restore it.'
            : contents.otherIdentity > 0
              ? 'This backup was made with another secret. Sign in with that secret to restore it.'
              : 'There is no Atomic backup in this folder.'}
        </p>
        <Row>
          <Button subtle onClick={onClose}>
            Back
          </Button>
        </Row>
      </Column>
    );
  }

  return (
    <Column gap='0.75rem'>
      <p>
        Choose the drives to restore. Changes you made since the backup are
        kept.
      </p>
      {contents.drives.map(({ subject, name, lastBackup }) => (
        <SettingCheckbox
          key={subject}
          checked={!skipped.includes(subject)}
          disabled={busy}
          onChange={checked =>
            setSkipped(
              checked
                ? skipped.filter(other => other !== subject)
                : [...skipped, subject],
            )
          }
          hint={lastChangeText(lastBackup)}
        >
          {name}
        </SettingCheckbox>
      ))}
      {contents.otherIdentity > 0 && (
        <Muted>
          This folder also has drives that were backed up with another secret.
        </Muted>
      )}
      {contents.newerVersion > 0 && (
        <Muted>
          This folder also has drives that a newer version of Atomic backed up.
          Update this app to restore those.
        </Muted>
      )}
      <Row center gap='1ch'>
        <Button
          disabled={busy || chosen.length === 0}
          onClick={() => void onRestore(chosen).then(setRestored)}
        >
          Restore
        </Button>
        <Button subtle disabled={busy} onClick={onClose}>
          Cancel
        </Button>
      </Row>
    </Column>
  );
}

/**
 * Desktop only: keep an encrypted copy of the drives in a folder, and get them
 * back from one. Rendered only when `isFolderBackupAvailable()`.
 */
export function FolderBackupSettings(): React.JSX.Element {
  const [agent] = useCurrentAgent();

  // Another account has another folder and other drives.
  return agent ? (
    <FolderBackup key={agent.subject} />
  ) : (
    <p>Sign in to back up your drives, or to restore a backup.</p>
  );
}

function FolderBackup() {
  const store = useStore();
  const [status, setStatus] = useState<FolderBackupStatus>();
  const [contents, setContents] = useState<FolderBackupContents>();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let current = true;

    const read = () =>
      getFolderBackup(store)
        .then(next => {
          if (current) setStatus(next);
        })
        // The node is still starting, or switching accounts.
        .catch(() => undefined);

    void read();
    const stop = onFolderBackupChanged(read);
    // The disk can come and go, and the node can still be starting.
    const timer = setInterval(read, 5000);

    return () => {
      current = false;
      stop();
      clearInterval(timer);
    };
  }, [store]);

  const run = async <T,>(work: () => Promise<T>): Promise<T | undefined> => {
    setBusy(true);

    try {
      return await work();
    } catch (error) {
      toast.error(`${error instanceof Error ? error.message : error}`);
    } finally {
      setBusy(false);
    }
  };

  const backUp = async () => {
    const next = await runFolderBackup(store);
    setStatus(next);

    if (next.state === 'busy') {
      toast.error('Another app or computer is using this folder.');
    }
  };

  const choose = async () => {
    if (await chooseBackupFolder(store)) await backUp();
  };

  const include = async (drive: BackedUpDrive, included: boolean) => {
    await includeInFolderBackup(store, drive.subject, included);
    if (included) await backUp();
  };

  const open = async () => {
    const found = await openFolderBackup(store);
    if (found) setContents(found);
  };

  const progress = status?.progress;
  const working = busy || !status || !!progress;
  const elsewhere = status?.drives.filter(
    drive =>
      drive.included &&
      !drive.here &&
      drive.report.lastBackup === null &&
      drive.report.problems.every(problem => problem.kind === 'not-here'),
  );

  const progressLine = progress && (
    <p role='status'>
      {progress.restoring ? 'Restoring' : 'Backing up'} {progress.drive}
      {progress.total > 1 && ` (${progress.done + 1}/${progress.total})`}…
    </p>
  );

  if (contents) {
    return (
      <Column gap='0.75rem'>
        <Restore
          contents={contents}
          busy={working}
          onRestore={drives => run(() => restoreFolderBackup(store, drives))}
          onClose={() => setContents(undefined)}
        />
        {progressLine}
      </Column>
    );
  }

  return (
    <Column gap='0.75rem'>
      <p>
        Keep an encrypted copy of your drives in a folder, for example on an
        external disk. Only your secret opens it, so keep that secret somewhere
        else.
      </p>
      {status?.folder && (
        <p>
          Folder: <Path>{status.folder}</Path>
        </p>
      )}
      {status?.state === 'away' && (
        <Problem role='status'>
          <FaTriangleExclamation aria-hidden /> This folder is not available
          now. The backup continues when it is back.
        </Problem>
      )}
      {status?.failed && status.state !== 'away' && (
        <div role='alert'>
          <Problem>
            <FaTriangleExclamation aria-hidden /> The last backup did not work,
            so this folder may lack your newest changes. Atomic keeps trying.
          </Problem>
          <Detail>{status.failed}</Detail>
        </div>
      )}
      {status?.folder &&
        status.drives
          .filter(drive => !elsewhere?.includes(drive))
          .map(drive => (
            <DriveRow
              key={drive.subject}
              drive={drive}
              disabled={working}
              onChange={included => void run(() => include(drive, included))}
            />
          ))}
      {status?.folder && !!elsewhere?.length && !progress && (
        <Problem>
          <FaTriangleExclamation aria-hidden /> Not on this computer, so not in
          the backup:{' '}
          {elsewhere.map((drive, i) => (
            <React.Fragment key={drive.subject}>
              {i > 0 && ', '}
              <DriveName drive={drive} />
            </React.Fragment>
          ))}
        </Problem>
      )}
      {progressLine}
      <Row center gap='1ch' wrapItems>
        {status?.folder ? (
          <>
            <Button
              onClick={() => void run(backUp)}
              disabled={working || status.state === 'away'}
            >
              Back up now
            </Button>
            <Button subtle onClick={() => void run(choose)} disabled={working}>
              Change folder
            </Button>
          </>
        ) : (
          <Button onClick={() => void run(choose)} disabled={working}>
            Choose folder
          </Button>
        )}
        <Button subtle onClick={() => void run(open)} disabled={working}>
          Restore from a folder
        </Button>
        {status?.folder && (
          <Button
            subtle
            onClick={() => void run(() => stopFolderBackup(store))}
            disabled={working}
          >
            Stop backing up
          </Button>
        )}
      </Row>
    </Column>
  );
}

const Muted = styled.p`
  color: ${p => p.theme.colors.textLight};
`;

const Detail = styled(Muted)`
  overflow-wrap: anywhere;
`;

const UnderCheckbox = styled.div`
  padding-inline-start: 26px;
`;

const Problem = styled.p`
  && {
    margin-bottom: 0;
  }

  overflow-wrap: anywhere;

  svg {
    color: ${p => p.theme.colors.warning};
  }
`;

const Path = styled.span`
  overflow-wrap: anywhere;
  font-weight: 500;
`;
