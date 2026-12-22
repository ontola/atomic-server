import { useEffect, useState } from 'react';
import { styled } from 'styled-components';
import toast from 'react-hot-toast';
import { FaFolderOpen } from 'react-icons/fa6';
import { Button } from '@tomic/ui/components/Button';
import { Column, Row } from '@tomic/ui/components/Row';
import {
  getVirtualDriveStatus,
  openVirtualDrive,
  startVirtualDrive,
  stopVirtualDrive,
  type VirtualDriveStatus,
} from '../../helpers/virtualDrive';

/**
 * Desktop-only: turn the virtual drive on/off. Starting it runs the local NFS
 * server and mounts your drives into the filesystem; stopping it unmounts. No
 * terminal needed. Rendered only when `isVirtualDriveAvailable()` (see the
 * caller in AppSettings), so it can assume the Tauri commands exist.
 */
export function VirtualDriveSettings(): React.JSX.Element {
  const [status, setStatus] = useState<VirtualDriveStatus | undefined>();
  const [busy, setBusy] = useState(true);

  useEffect(() => {
    getVirtualDriveStatus()
      .then(setStatus)
      .catch(() => undefined)
      .finally(() => setBusy(false));
  }, []);

  const run = async (command: () => Promise<VirtualDriveStatus | void>) => {
    setBusy(true);
    const next = await command().catch((error: unknown) => {
      toast.error(`${error}`);

      // Stop can unmount successfully before the final file flush fails.
      return getVirtualDriveStatus().catch(() => undefined);
    });

    if (next) {
      setStatus(next);
    }

    setBusy(false);
  };

  const runningUnmounted = status?.running && !status.mounted;

  return (
    <Column gap='0.75rem'>
      <p>
        Mount your Atomic drives as a folder on this computer. Your files,
        folders and documents show up in your file manager, and changes you make
        there sync back.
      </p>
      {runningUnmounted && (
        <p role='status'>
          The folder is unmounted. The virtual drive service is still running.
        </p>
      )}
      <Row center gap='1ch'>
        {runningUnmounted ? (
          <>
            <Button onClick={() => run(stopVirtualDrive)} disabled={busy}>
              Stop service
            </Button>
            <Button
              subtle
              onClick={() => run(startVirtualDrive)}
              disabled={busy}
            >
              Mount folder
            </Button>
          </>
        ) : status?.mounted ? (
          <Button onClick={() => run(stopVirtualDrive)} disabled={busy}>
            Turn off
          </Button>
        ) : (
          <Button onClick={() => run(startVirtualDrive)} disabled={busy}>
            Turn on
          </Button>
        )}
        {status?.mounted && status.mount_path && (
          <>
            <Mounted>Mounted at {status.mount_path}</Mounted>
            <Button
              subtle
              onClick={() => run(openVirtualDrive)}
              disabled={busy}
              title='Open in file manager'
            >
              <FaFolderOpen /> Open
            </Button>
          </>
        )}
      </Row>
    </Column>
  );
}

const Mounted = styled.span`
  color: ${p => p.theme.colors.main};
  font-weight: 500;
`;
