import { useEffect, useState, type JSX } from 'react';
import { styled, useTheme } from 'styled-components';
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
import { FaCircleCheck, FaPlug } from 'react-icons/fa6';
import { Spinner } from '@tomic/ui/components/Spinner';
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
import { useAdvertisedMcpUrl } from '../../hooks/useAdvertisedMcpUrl';
import {
  AGENT_CLIENTS,
  CONNECT_AGENTS_GUIDE,
  mcpUrl,
  setupCommand,
  setupPrompt,
  type AgentClient,
  type AgentClientId,
} from './agentClients';

/** Opens the Connect dialog, from the AI settings. */
export function ConnectAgentsButton(): JSX.Element {
  const [dialogProps, show, , isOpen] = useDialog();

  return (
    <>
      <Button onClick={show} data-test='connect-agents-open'>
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
  const hosted = !!drive && !store.isUnhostedDrive(drive);
  // A server a gateway serves under one address for everyone (a hosting
  // provider's) says so on `/server`; that address is the one to give out.
  const advertised = useAdvertisedMcpUrl(
    hosted && !isRunningInTauri() ? store.getServerUrl() : undefined,
  );

  if (isRunningInTauri()) {
    return { url: mcpUrl(getLocalServerOrigin()), local: true };
  }

  // A drive no server hosts lives in the browser: no agent can reach it.
  if (!hosted) {
    return { local: false };
  }

  if (advertised) {
    return { url: advertised, local: false };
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
        <Column gap='1.5rem'>
          <SegmentedControl
            aria-label='Apps and agents'
            value={clientId}
            onChange={setClientId}
            options={AGENT_CLIENTS.map(c => ({ value: c.id, label: c.name }))}
          />
          {!url ? (
            <Column gap='0.5rem'>
              <p>
                Chat agents can reach drives that a server hosts, and no server
                hosts this drive.
              </p>
              <HostingHint reason='own-server' drive={drive} />
            </Column>
          ) : client.cloud && local ? (
            <p>
              {client.name} connects from the internet, so it cannot reach{' '}
              <code>{url}</code>. Connect it from the web app, to a drive that a
              server hosts.
            </p>
          ) : (
            <Steps>
              <Step title={`Add Atomic to ${client.name}`}>
                <AddStep client={client} url={url} />
              </Step>
              <Step title='Sign in and approve'>
                <p>
                  {client.name} opens Atomic in your browser. Choose the drives
                  it may use and whether it may edit them. You can revoke it at
                  any time under Connected apps.
                </p>
              </Step>
              <Step title='Check it works'>
                <FirstRequest clientName={client.name} />
              </Step>
            </Steps>
          )}
        </Column>
      </DialogContent>
    </>
  );
}

function Step({
  title,
  children,
}: React.PropsWithChildren<{ title: string }>): JSX.Element {
  return (
    <li>
      <Column gap='0.5rem'>
        <h2>{title}</h2>
        {children}
      </Column>
    </li>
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

  // Mounted once the list has loaded, so it sees what was there before.
  if (home.loading) {
    return <Listening clientName={clientName} />;
  }

  return <NewAgents apps={apps} clientName={clientName} />;
}

function NewAgents({
  apps,
  clientName,
}: {
  apps: string[];
  clientName: string;
}): JSX.Element {
  // What was connected before the dialog opened does not count.
  const [before] = useState(apps);
  const [connected, setConnected] = useState<string>();

  if (connected !== undefined) {
    return <Connected name={connected} />;
  }

  return (
    <>
      <Listening clientName={clientName} />
      {apps
        .filter(app => !before.includes(app))
        .map(agent => (
          <WatchAgent key={agent} subject={agent} onUsed={setConnected} />
        ))}
    </>
  );
}

function Listening({ clientName }: { clientName: string }): JSX.Element {
  return (
    <Row
      as='p'
      gap='1ch'
      align='center'
      role='status'
      data-test='connect-agents-listening'
    >
      <Spinner size='1em' />
      Listening for a request from {clientName}…
    </Row>
  );
}

function Connected({ name }: { name: string }): JSX.Element {
  const theme = useTheme();

  return (
    <Row
      as='p'
      gap='1ch'
      align='center'
      role='status'
      data-test='connect-agents-connected'
    >
      <FaCircleCheck color={theme.colors.success} />
      Connected: {name} made its first request.
    </Row>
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

const Steps = styled.ol`
  display: flex;
  flex-direction: column;
  gap: ${p => p.theme.size(6)};
  margin: 0;
  padding-inline-start: 1.5rem;
  min-width: 0;

  li::marker {
    font-weight: 600;
  }

  h2 {
    font-size: 1rem;
    margin: 0;
  }

  p {
    margin: 0;
  }
`;

/** Keeps the last characters of a line clear of the copy button. */
const Code = styled(CodeBlock)`
  padding-inline-end: 3.5rem;
  overflow-wrap: anywhere;
`;
