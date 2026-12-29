import { useEffect, useState } from 'react';
import { styled } from 'styled-components';
import { invoke } from '@tauri-apps/api/core';
import { useStore } from '@tomic/react';
import { Button } from '@tomic/ui/components/Button';
import { Column, Row } from '@tomic/ui/components/Row';
import { Input, InputWrapper } from '@tomic/ui/components/forms/InputStyles';
import { Spinner } from '../../components/Spinner';
import { normalizeServerUrl } from '../../helpers/serverUrl';
import { fetchManagedInfo } from '../../helpers/managedServer';
import {
  reopenRestoredDrive,
  deviceHasDriveData,
} from '../../helpers/driveData';

const UNAUTHORIZED = 'Unauthorized';

interface WorkspacePeer {
  nodeId: string;
  name?: string;
}

type Discovery =
  | { phase: 'searching' | 'fetching' }
  | { phase: 'ready'; peer: WorkspacePeer }
  | { phase: 'failed'; error: string; peer?: WorkspacePeer };

async function findPeer(drive: string, address?: string) {
  if (!address) return invoke<WorkspacePeer>('discover_workspace', { drive });

  const { nodeId } = await fetchManagedInfo(normalizeServerUrl(address));
  if (!nodeId)
    throw new Error('That address did not return a device pairing ID.');

  return invoke<WorkspacePeer>('discover_workspace', { drive, nodeId });
}

/** Discovery inspects access; fetching requires the button below. */
export function DiscoverWorkspace({
  drive,
  onConnected,
  onFetching,
}: {
  drive: string;
  onConnected: (drive: string) => void;
  /** A fetch started, or it failed. */
  onFetching?: (running: boolean) => void;
}) {
  const store = useStore();
  const [status, setStatus] = useState<Discovery>({ phase: 'searching' });
  const [address, setAddress] = useState('');
  const [lookup, setLookup] = useState<{ address?: string }>({});

  // An explicit address can supersede a slow automatic lookup.
  useEffect(() => {
    let cancelled = false;
    void findPeer(drive, lookup.address).then(
      peer => {
        if (!cancelled) setStatus({ phase: 'ready', peer });
      },
      error => {
        if (!cancelled) setStatus({ phase: 'failed', error: String(error) });
      },
    );

    return () => {
      cancelled = true;
    };
  }, [drive, lookup]);

  function search(server?: string) {
    setStatus({ phase: 'searching' });
    setLookup({ address: server });
  }

  async function fetchWorkspace(peer: WorkspacePeer) {
    setStatus({ phase: 'fetching' });
    onFetching?.(true);

    try {
      await invoke('fetch_workspace', { drive, nodeId: peer.nodeId });

      if (!(await deviceHasDriveData(store, drive, { refresh: true }))) {
        setStatus({
          phase: 'failed',
          peer,
          error:
            'The connection finished, but your workspace is not available here yet.',
        });
        onFetching?.(false);

        return;
      }

      await reopenRestoredDrive(store, drive);
      onConnected(drive);
    } catch (e) {
      setStatus({ phase: 'failed', peer, error: String(e) });
      onFetching?.(false);
    }
  }

  const peer = 'peer' in status ? status.peer : undefined;
  const denied =
    status.phase === 'failed' && status.error.includes(UNAUTHORIZED);

  return (
    <Panel>
      {status.phase === 'searching' || status.phase === 'fetching' ? (
        <Row center role='status' aria-busy='true' gap='0.5rem'>
          <Spinner size='1rem' />
          {status.phase === 'searching'
            ? 'Looking for your drive…'
            : 'Fetching your drive…'}
        </Row>
      ) : status.phase === 'ready' ? (
        <p role='status'>
          Found a copy of your drive. Fetch it to open it on this device.
        </p>
      ) : (
        <p role='alert'>
          {denied
            ? 'This account can’t read the drive on that device.'
            : peer
              ? 'Couldn’t fetch your drive. Check that the other device is online.'
              : 'We couldn’t find a reachable device with your drive.'}
        </p>
      )}
      {(status.phase === 'ready' || status.phase === 'failed') && (
        <>
          <details>
            <summary>Connection details</summary>
            {peer && <p>{peer.name || peer.nodeId.slice(0, 12)}</p>}
            {status.phase === 'failed' && <p>{status.error}</p>}
          </details>
          {peer && !denied ? (
            <Button type='button' onClick={() => void fetchWorkspace(peer)}>
              {status.phase === 'failed'
                ? 'Try fetching again'
                : 'Fetch workspace'}
            </Button>
          ) : (
            <Button subtle onClick={() => search()}>
              Search again
            </Button>
          )}
        </>
      )}
      <form
        onSubmit={e => {
          e.preventDefault();
          if (address.trim() && status.phase !== 'fetching')
            search(address.trim());
        }}
      >
        <Column gap='0.5rem'>
          <label htmlFor='workspace-address'>Server address</label>
          <Row gap='0.5rem' wrapItems>
            <Input
              id='workspace-address'
              placeholder='your-server.example'
              autoComplete='off'
              disabled={status.phase === 'fetching'}
              value={address}
              onChange={e => setAddress(e.target.value)}
            />
            <Button
              type='submit'
              subtle
              disabled={!address.trim() || status.phase === 'fetching'}
            >
              Check server
            </Button>
          </Row>
        </Column>
      </form>
    </Panel>
  );
}

const Panel = styled.section`
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
  font-size: 0.9rem;
  overflow-wrap: anywhere;
  p {
    margin: 0;
  }
  ${InputWrapper} {
    flex-basis: 12rem;
    min-width: 0;
  }
  details {
    color: ${p => p.theme.colors.textLight};
  }
  summary {
    cursor: pointer;
  }
  input {
    min-width: 0;
    width: 100%;
  }
`;
