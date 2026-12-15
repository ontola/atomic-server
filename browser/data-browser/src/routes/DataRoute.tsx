import { useEffect, useRef, useState } from 'react';
import styled from 'styled-components';
import {
  asError,
  useSaveState,
  useCreatedAt,
  useCreatedBy,
  signRequest,
  useStore,
  isAtomicIdentifier,
  type Resource,
} from '@tomic/react';
import { createRoute } from '@tanstack/react-router';
import AllProps from '@tomic/resource-ui/components/AllProps';
import { OneLine } from '@tomic/resource-ui/components/ValueComp';
import { AtomicLink } from '@tomic/resource-ui/components/AtomicLink';
import { PropValRow, PropertyLabel } from '../components/PropVal';
import { CommitDetail } from '../components/CommitDetail';
import { Button, ButtonSubtle } from '@tomic/ui/components/Button';
import { ErrMessage } from '@tomic/ui/components/forms/InputStyles';
import { useSettings } from '../helpers/AppSettings';
import { CodeBlock } from '../components/CodeBlock';
import { Row } from '@tomic/ui/components/Row';
import { ResourceUsage } from '@tomic/resource-ui/components/ResourceUsage/index';
import { prettyPrintJson } from '../helpers/prettyPrintJson';
import { pathNames } from './paths';
import { appRoute } from './RootRoutes';
import {
  ResourceActionPage,
  type ResourceActionProps,
} from './ResourceActionPage';

export const DataRoute = createRoute({
  path: pathNames.data,
  component: () => <ResourceActionPage action='data' Content={Data} />,
  getParentRoute: () => appRoute,
});

function Data({ resource }: ResourceActionProps) {
  const subject = resource.subject;
  const createdAt = useCreatedAt(resource);
  const createdBy = useCreatedBy(resource);

  return (
    <>
      <AllProps resource={resource} editable columns>
        <PropValRow>
          <PropertyLabel title='Resource URL or ID'>Subject</PropertyLabel>
          <OneLine title={subject}>
            <AtomicLink subject={subject}>{subject}</AtomicLink>
          </OneLine>
        </PropValRow>
        {(createdBy || createdAt) && (
          <PropValRow>
            <PropertyLabel title='Creator and time of the first commit'>
              Created
            </PropertyLabel>
            <OneLine>
              <CommitDetail createdAt={createdAt} createdBy={createdBy} />
            </OneLine>
          </PropValRow>
        )}
      </AllProps>
      <SaveStatus resource={resource} />
      <ResourceCode subject={subject} />
      <h2>Usage</h2>
      <ResourceUsage resource={resource} />
    </>
  );
}

function SaveStatus({ resource }: { resource: Resource }) {
  const { kind, error, reason } = useSaveState(resource);

  if (kind === 'idle') return null;
  if (kind === 'queued')
    return (
      <p role='status'>
        Saved locally. Waiting to sync.
        {reason === 'retry' && error && <> {error}</>}
      </p>
    );
  if (kind === 'saving' || kind === 'scheduled')
    return <p role='status'>Saving…</p>;

  return (
    <Row center wrapItems>
      <strong role='status'>Unsaved changes</strong>
      {error && <ErrMessage role='alert'>{error}</ErrMessage>}
      <Button
        onClick={() =>
          resource.save().catch(() => {
            // useSaveState reports the save error or the offline queue state.
          })
        }
      >
        Save
      </Button>
    </Row>
  );
}

const formats = [
  { id: 'json-ad', type: 'application/ad+json', label: 'JSON-AD' },
  { id: 'json', type: 'application/json', label: 'JSON' },
  { id: 'json-ld', type: 'application/ld+json', label: 'JSON-LD' },
  { id: 'turtle', type: 'text/turtle', label: 'Turtle / N-triples / N3' },
];

type Preview = { format: string; text?: string; error?: string };

function ResourceCode({ subject }: { subject: string }) {
  const store = useStore();
  const { agent } = useSettings();
  const [preview, setPreview] = useState<Preview>();
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);

  async function fetchAs(format: string) {
    // Switching formats must not let an earlier, slower request replace the result.
    pending.current?.abort();
    const request = new AbortController();
    pending.current = request;
    setPreview({ format });

    try {
      const url = isAtomicIdentifier(subject)
        ? `${store.getServerUrl()}/resource?subject=${encodeURIComponent(subject)}`
        : subject;
      const accept = { Accept: format };
      const headers = agent ? await signRequest(url, agent, accept) : accept;
      const response = await fetch(url, { headers, signal: request.signal });
      if (request.signal.aborted) return;

      if (!response.ok) {
        setPreview({
          format,
          error: `${response.status} ${response.statusText}`.trim(),
        });

        return;
      }

      const body = await response.text();

      if (!request.signal.aborted)
        setPreview({ format, text: prettyPrintJson(body, format) });
    } catch (error) {
      if (!request.signal.aborted)
        setPreview({ format, error: asError(error).message });
    }
  }

  return (
    <>
      <h2>Code</h2>
      <Row wrapItems>
        {formats.map(({ id, type, label }) => (
          <FormatButton
            key={id}
            type='button'
            aria-pressed={preview?.format === type}
            data-test={`fetch-${id}`}
            onClick={() => fetchAs(type)}
          >
            {label}
          </FormatButton>
        ))}
      </Row>
      {preview &&
        (preview.error !== undefined ? (
          <ErrMessage role='alert'>
            Could not load data. {preview.error}
          </ErrMessage>
        ) : preview.text === undefined ? (
          <p role='status'>Loading...</p>
        ) : (
          <CodeBlock content={preview.text} />
        ))}
    </>
  );
}

const FormatButton = styled(ButtonSubtle)`
  &[aria-pressed='true'] {
    --button-bg-color: ${p => p.theme.colors.main};
    --button-text-color: ${p => p.theme.colors.bg};
    --button-border-color: ${p => p.theme.colors.main};
  }
`;
