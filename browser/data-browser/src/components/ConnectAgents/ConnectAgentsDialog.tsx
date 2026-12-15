import { useEffect, useState, type JSX } from 'react';
import { css, styled, keyframes } from 'styled-components';
import {
  core,
  dataBrowser,
  forms,
  isLoopbackHost,
  useArray,
  useResource,
  useStore,
  useString,
  useValue,
} from '@tomic/react';
import { FaPlug } from 'react-icons/fa6';
import { Button } from '@tomic/ui/components/Button';
import { Column, Row } from '@tomic/ui/components/Row';
import { CodeBlock } from '@tomic/resource-ui/components/CodeBlock';
import {
  Dialog,
  DialogContent,
  DialogTitle,
  useDialog,
} from '@tomic/resource-ui/components/Dialog/index';
import { SegmentedControl } from '../SegmentedControl';
import { HostingHint } from '../HostingHint';
import { useSettings } from '../../helpers/AppSettings';
import { getLocalServerOrigin, isRunningInTauri } from '../../helpers/tauri';
import { usePrivateDrive } from '../../hooks/usePrivateDrive';
import {
  AGENT_CLIENTS,
  CONNECT_AGENTS_GUIDE,
  mcpUrl,
  setupCommand,
  setupPrompt,
  type AgentClient,
  type AgentClientId,
} from './agentClients';

/** Opens the Connect dialog. Used in AI settings and Connected apps. */
export function ConnectAgentsButton({
  subtle,
  onClosed,
}: {
  subtle?: boolean;
  /** After the dialog closed, for a list that may have grown meanwhile. */
  onClosed?: () => void;
}): JSX.Element {
  const [dialogProps, show, , isOpen] = useDialog({
    onCancel: onClosed,
    onSuccess: onClosed,
  });

  return (
    <>
      <Button subtle={subtle} onClick={show} data-test='connect-agents-open'>
        <FaPlug /> Connect an app or agent
      </Button>
      <Dialog {...dialogProps} width='52rem' labelledBy='connect-agents-title'>
        {isOpen && <ConnectAgentsContent />}
      </Dialog>
    </>
  );
}

/** Which `/mcp` this person's agents should use, or why there is none. */
function useMcpTarget(): {
  url?: string;
  /** Only agents on this computer can reach it. */
  local: boolean;
} {
  const store = useStore();
  const { drive } = useSettings();

  if (isRunningInTauri()) {
    return { url: mcpUrl(getLocalServerOrigin()), local: true };
  }

  // A drive no server hosts lives in the browser: no agent can reach it.
  if (!drive || store.isUnhostedDrive(drive)) {
    return { local: false };
  }

  const server = store.getServerUrl();
  let local = false;

  try {
    local = isLoopbackHost(new URL(server).hostname);
  } catch {
    // Not a URL: shown as is.
  }

  return { url: mcpUrl(server), local };
}

function ConnectAgentsContent(): JSX.Element {
  const [clientId, setClientId] = useState<AgentClientId>('claude');
  const client = AGENT_CLIENTS.find(c => c.id === clientId)!;
  const { url, local } = useMcpTarget();
  const { drive } = useSettings();

  return (
    <>
      <DialogTitle>
        <h1 id='connect-agents-title'>Connect an app or agent</h1>
      </DialogTitle>
      <DialogContent>
        <Layout>
          <ClientList role='tablist' aria-label='Apps and agents'>
            {AGENT_CLIENTS.map(c => (
              <ClientButton
                key={c.id}
                role='tab'
                aria-selected={c.id === clientId}
                data-test={`connect-agents-client-${c.id}`}
                onClick={() => setClientId(c.id)}
              >
                {c.name}
              </ClientButton>
            ))}
          </ClientList>
          <Steps role='tabpanel' aria-label={client.name}>
            {!url ? (
              <Column gap='0.5rem'>
                <p>
                  Chat agents can reach drives that a server hosts, and no
                  server hosts this drive.
                </p>
                <HostingHint reason='own-server' drive={drive} />
              </Column>
            ) : client.cloud && local ? (
              <p>
                {client.name} connects from the internet, so it cannot reach{' '}
                <code>{url}</code>. Connect it from the web app, to a drive that
                a server hosts.
              </p>
            ) : (
              <>
                <Step n={1} title={`Add Atomic to ${client.name}`}>
                  <AddStep client={client} url={url} />
                </Step>
                <Step n={2} title='Sign in and approve'>
                  <p>
                    {client.name} opens Atomic in your browser. Choose the
                    drives it may use and whether it may edit them. You can
                    revoke it at any time under Connected apps.
                  </p>
                  <Row gap='0.5rem'>
                    <Chip>Read</Chip>
                    <Chip>Edit</Chip>
                  </Row>
                </Step>
                <Step n={3} title='Check it works'>
                  <FirstRequest clientName={client.name} />
                </Step>
              </>
            )}
          </Steps>
        </Layout>
      </DialogContent>
    </>
  );
}

function Step({
  n,
  title,
  children,
}: React.PropsWithChildren<{ n: number; title: string }>): JSX.Element {
  return (
    <StepRow>
      <StepNumber aria-hidden>{n}</StepNumber>
      <Column gap='0.5rem' style={{ minWidth: 0, flex: 1 }}>
        <h2>{title}</h2>
        {children}
      </Column>
    </StepRow>
  );
}

function AddStep({
  client,
  url,
}: {
  client: AgentClient;
  url: string;
}): JSX.Element {
  const [tab, setTab] = useState<'command' | 'prompt'>('command');
  const command = setupCommand(client.id, url);

  if (!command) {
    return (
      <>
        {client.id === 'claude' && (
          <p>
            In Claude, open Settings, Connectors and choose Add custom
            connector. Name it Atomic and paste this URL.
          </p>
        )}
        {client.id === 'chatgpt' && (
          <p>
            In ChatGPT, open Settings, Apps and connectors, Advanced settings
            and turn on Developer mode. Then create a connector named Atomic,
            paste this URL and choose OAuth.
          </p>
        )}
        {client.id === 'other' && (
          <p>
            Add a server with this URL. It speaks Streamable HTTP and signs in
            with OAuth.{' '}
            <a href={CONNECT_AGENTS_GUIDE} target='_blank' rel='noreferrer'>
              Setup guide
            </a>
          </p>
        )}
        <Code content={url} wordWrap />
      </>
    );
  }

  return (
    <>
      <SegmentedControl
        aria-label='How to add it'
        value={tab}
        onChange={setTab}
        options={[
          { value: 'command', label: 'Command' },
          { value: 'prompt', label: 'Prompt' },
        ]}
      />
      {tab === 'command' ? (
        <>
          {client.id === 'cursor' ? (
            <p>
              Add this to <code>~/.cursor/mcp.json</code>, then choose Connect
              next to atomic in Cursor&apos;s MCP settings.
            </p>
          ) : (
            <p>Run this in a terminal.</p>
          )}
          <Code content={command} wordWrap />
          {client.id === 'claude-code' && (
            <p>
              Then run <code>/mcp</code> in Claude Code and choose atomic to
              sign in.
            </p>
          )}
          {client.id === 'gemini' && (
            <p>
              Then run <code>/mcp auth atomic</code> in Gemini CLI to sign in.
            </p>
          )}
        </>
      ) : (
        <>
          <p>Paste this into {client.name}. It sets itself up.</p>
          <Code content={setupPrompt(url)} wordWrap />
        </>
      )}
    </>
  );
}

/**
 * Listens for the first request of an agent connected while this dialog is
 * open. Approving adds the agent to the person's connected apps; its first
 * call to `/mcp` makes the server set `used-at` on the agent's resource.
 */
function FirstRequest({ clientName }: { clientName: string }): JSX.Element {
  const { drive } = useSettings();
  const { privateDrive } = usePrivateDrive();
  const home = useResource(privateDrive ?? drive);
  const [apps] = useArray(home, dataBrowser.properties.resources);
  const [before, setBefore] = useState<string[]>();
  const [connected, setConnected] = useState<string>();

  // What was connected before the dialog opened does not count.
  if (before === undefined && !home.loading) {
    setBefore(apps);
  }

  const fresh = before ? apps.filter(app => !before.includes(app)) : [];

  if (connected !== undefined) {
    return (
      <Status role='status' data-test='connect-agents-connected'>
        <Dot $live={false} />
        Connected: {connected} made its first request.
      </Status>
    );
  }

  return (
    <>
      <Status role='status' data-test='connect-agents-listening'>
        <Dot $live />
        Listening for a request from {clientName}…
      </Status>
      {fresh.map(agent => (
        <WatchAgent key={agent} subject={agent} onUsed={setConnected} />
      ))}
    </>
  );
}

function WatchAgent({
  subject,
  onUsed,
}: {
  subject: string;
  onUsed: (name: string) => void;
}): null {
  const agent = useResource(subject);
  const [name] = useString(agent, core.properties.name);
  const [usedAt] = useValue(agent, forms.properties.usedAt);

  useEffect(() => {
    if (usedAt !== undefined) {
      onUsed(name ?? 'Your agent');
    }
  }, [usedAt, name, onUsed]);

  return null;
}

const pulse = keyframes`
  0% { box-shadow: 0 0 0 0 currentColor; }
  70% { box-shadow: 0 0 0 0.4rem transparent; }
  100% { box-shadow: 0 0 0 0 transparent; }
`;

const Layout = styled.div`
  display: grid;
  grid-template-columns: minmax(10rem, 13rem) 1fr;
  gap: ${p => p.theme.size(6)};

  @container (max-width: 560px) {
    grid-template-columns: 1fr;
    gap: ${p => p.theme.size(4)};
  }
`;

const ClientList = styled.div`
  display: flex;
  flex-direction: column;
  gap: ${p => p.theme.size(1)};

  @container (max-width: 560px) {
    flex-direction: row;
    flex-wrap: wrap;
  }
`;

const ClientButton = styled.button`
  appearance: none;
  border: none;
  background: none;
  font: inherit;
  color: ${p => p.theme.colors.text};
  text-align: start;
  padding: ${p => p.theme.size(2)} ${p => p.theme.size(3)};
  border-radius: ${p => p.theme.radius};
  cursor: pointer;

  &:hover {
    background-color: ${p => p.theme.colors.bg1};
  }

  &[aria-selected='true'] {
    background-color: ${p => p.theme.colors.mainSelectedBg};
    color: ${p => p.theme.colors.mainSelectedFg};
    font-weight: 600;
  }

  @container (max-width: 560px) {
    border: 1px solid ${p => p.theme.colors.bg2};
  }
`;

const Steps = styled.div`
  display: flex;
  flex-direction: column;
  gap: ${p => p.theme.size(6)};
  min-width: 0;

  h2 {
    font-size: 1rem;
    margin: 0;
  }

  p {
    margin: 0;
  }
`;

const StepRow = styled.section`
  display: flex;
  gap: ${p => p.theme.size(3)};
`;

const StepNumber = styled.span`
  flex: none;
  display: grid;
  place-items: center;
  width: 1.6rem;
  height: 1.6rem;
  border-radius: 50%;
  font-size: 0.85rem;
  font-weight: 600;
  background-color: ${p => p.theme.colors.bg1};
`;

/** Keeps the last characters of a line clear of the copy button. */
const Code = styled(CodeBlock)`
  padding-inline-end: 3.5rem;
  overflow-wrap: anywhere;
`;

const Chip = styled.span`
  padding: 0.125rem ${p => p.theme.size(3)};
  border-radius: 999px;
  border: 1px solid ${p => p.theme.colors.bg2};
  font-size: 0.85rem;
  color: ${p => p.theme.colors.textLight};
`;

const Status = styled.p`
  display: flex;
  align-items: center;
  gap: 1ch;
`;

const Dot = styled.span<{ $live: boolean }>`
  flex: none;
  width: 0.6rem;
  height: 0.6rem;
  border-radius: 50%;
  color: ${p => (p.$live ? p.theme.colors.main : p.theme.colors.success)};
  background-color: currentColor;

  @media (prefers-reduced-motion: no-preference) {
    ${p =>
      p.$live &&
      css`
        animation: ${pulse} 1.6s infinite;
      `}
  }
`;
