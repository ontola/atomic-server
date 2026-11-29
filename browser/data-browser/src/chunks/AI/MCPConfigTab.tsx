import { useId, useState } from 'react';
import { plural } from '@tomic/resource-ui/helpers/plural';
import { styled } from 'styled-components';
import { Row, Column } from '@tomic/ui/components/Row';
import { FaPlus, FaPen, FaTrash } from 'react-icons/fa6';
import { Button } from '@tomic/ui/components/Button';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import { SkeletonButton } from '@tomic/ui/components/SkeletonButton';
import { BasicSelect } from '@tomic/ui/components/forms/BasicSelect';
import { Input, TextAreaStyled } from '@tomic/ui/components/forms/InputStyles';
import Field from '@tomic/resource-ui/components/forms/Field';
import { useAISettings } from '@components/AI/AISettingsContext';
import { Checkbox, CheckboxLabel } from '@tomic/ui/components/forms/Checkbox';
import toast from 'react-hot-toast';
import { isRunningInTauri } from '../../helpers/tauri';
import {
  addStdioServer,
  addStdioServers,
  removeStdioServer,
} from '../../helpers/mcpStdio';
import type { MCPRemoteServer, MCPServer } from './types';
import {
  candidateToServer,
  commandLine,
  describeServer,
  importableCandidates,
  type McpImportCandidate,
} from './mcpServers';
import { getDefaultMCPServer } from './defaultMCPServers';
import { ConfigEditorDialog } from './ConfigEditorDialog';

const generateId = () => crypto.randomUUID();

/** What the form edits: one flat shape for every transport, made into an `MCPServer` on save. */
interface ServerDraft {
  id: string;
  name: string;
  transport: MCPServer['transport'];
  url: string;
  headers?: Record<string, string>;
  command: string;
  /** One argument per line. */
  args: string;
  env?: Record<string, string>;
}

const emptyDraft = (id: string): ServerDraft => ({
  id,
  name: '',
  transport: 'http',
  url: '',
  command: '',
  args: '',
});

const toDraft = (server: MCPServer): ServerDraft =>
  server.transport === 'stdio'
    ? {
        ...emptyDraft(server.id),
        name: server.name,
        transport: 'stdio',
        command: server.command,
        args: (server.args ?? []).join('\n'),
        env: Object.fromEntries((server.envNames ?? []).map(n => [n, ''])),
      }
    : {
        ...emptyDraft(server.id),
        name: server.name,
        transport: server.transport,
        url: server.url,
        headers: server.headers,
      };

const draftArgs = (draft: ServerDraft) =>
  draft.args
    .split('\n')
    .map(a => a.trim())
    .filter(Boolean);

const toServer = (draft: ServerDraft): MCPRemoteServer => {
  const name = draft.name.trim();
  const headers = rowsToHeaders(
    Object.entries(draft.headers ?? {}).map(([key, value]) => ({ key, value })),
  );

  return {
    id: draft.id,
    name,
    transport: draft.transport as MCPRemoteServer['transport'],
    url: draft.url.trim(),
    ...(headers ? { headers } : {}),
  };
};

/** What the app is asked to add: it shows the person this command and only stores it on Allow. */
const toStdioRequest = (draft: ServerDraft, isNew: boolean) => ({
  ...(isNew ? {} : { id: draft.id }),
  name: draft.name.trim(),
  command: draft.command.trim(),
  args: draftArgs(draft),
  env: Object.fromEntries(
    Object.entries(draft.env ?? {}).filter(([key]) => key.trim()),
  ),
});

const canSaveDraft = (draft: ServerDraft | null) =>
  !!draft &&
  !!draft.name.trim() &&
  !!(draft.transport === 'stdio' ? draft.command.trim() : draft.url.trim());

type MCPHeaderRow = {
  id: string;
  key: string;
  value: string;
};

type Pairs = Record<string, string> | undefined;

const headersToRows = (headers: Pairs): MCPHeaderRow[] =>
  Object.entries(headers ?? {}).map(([key, value]) => ({
    id: generateId(),
    key,
    value,
  }));

const rowsToHeaders = (
  rows: Array<Pick<MCPHeaderRow, 'key' | 'value'>>,
): Pairs => {
  const headers = rows.reduce<Record<string, string>>((acc, row) => {
    const key = row.key.trim();
    const value = row.value.trim();

    if (key && value) {
      acc[key] = value;
    }

    return acc;
  }, {});

  return Object.keys(headers).length > 0 ? headers : undefined;
};

export const MCPConfigTab = () => {
  const { mcpServers, setMcpServers, refreshStdioServers } = useAISettings();
  const [editingServer, setEditingServer] = useState<ServerDraft | null>(null);
  const [isCreating, setIsCreating] = useState(false);
  const [importList, setImportList] = useState<McpImportCandidate[] | null>(
    null,
  );
  const [importPicked, setImportPicked] = useState<number[]>([]);
  const desktop = isRunningInTauri();

  const fail = (e: unknown) =>
    toast.error(e instanceof Error ? e.message : `${e}`);

  const handleSaveServer = async () => {
    if (!editingServer || !canSaveDraft(editingServer)) return;

    if (editingServer.transport === 'stdio') {
      // The desktop app asks the person in its own dialog and stores nothing
      // on Cancel.
      await addStdioServer(toStdioRequest(editingServer, isCreating))
        .then(refreshStdioServers)
        .catch(fail);

      return;
    }

    const serverToSave = toServer(editingServer);
    const remote = mcpServers.filter(s => s.transport !== 'stdio');

    setMcpServers(
      isCreating
        ? [...remote, serverToSave]
        : remote.map(s => (s.id === serverToSave.id ? serverToSave : s)),
    );
  };

  const handleOpenImport = async () => {
    const { invoke } = await import('@tauri-apps/api/core');
    const found = await invoke<McpImportCandidate[]>('mcp_import_candidates');
    const list = importableCandidates(found, mcpServers);

    setImportPicked([]);
    setImportList(list);
  };

  const handleImport = async () => {
    const chosen = (importList ?? []).filter((_, i) =>
      importPicked.includes(i),
    );
    const remote = chosen.filter(c => c.url).map(c => candidateToServer(c));
    const commands = chosen.filter(c => !c.url);

    if (remote.length > 0) {
      setMcpServers([...mcpServers, ...remote]);
    }

    if (commands.length > 0) {
      // One native confirmation lists every command.
      await addStdioServers(
        commands.map(c => ({
          name: c.name,
          command: c.command,
          args: c.args,
          env: c.env,
        })),
      )
        .then(refreshStdioServers)
        .catch(fail);
    }
  };

  const handleDeleteServer = (serverToDelete: MCPServer) => {
    if (getDefaultMCPServer(serverToDelete.id)) {
      return;
    }

    if (serverToDelete.transport === 'stdio') {
      removeStdioServer(serverToDelete.id)
        .then(refreshStdioServers)
        .catch(fail);

      return;
    }

    setMcpServers(mcpServers.filter(s => s.id !== serverToDelete.id));
  };

  const handleCreateNewServer = () => {
    setEditingServer(emptyDraft(generateId()));
    setIsCreating(true);
  };

  const handleEditServer = (server: MCPServer) => {
    setEditingServer(toDraft(server));
    setIsCreating(false);
  };

  const handleDialogClosed = () => {
    setEditingServer(null);
    setIsCreating(false);
  };

  return (
    <Column>
      <ServerList role='list' aria-label='MCP Servers'>
        {mcpServers.map(server => {
          const headerCount = Object.keys(
            server.transport === 'stdio' ? {} : (server.headers ?? {}),
          ).length;
          const isDefaultServer = !!getDefaultMCPServer(server.id);

          return (
            <ServerItem key={server.id}>
              <Column gap='0.25rem'>
                <strong>{server.name}</strong>
                <SubtleText>{describeServer(server)}</SubtleText>
                <SubtleText>Transport: {server.transport}</SubtleText>
                {isDefaultServer && <SubtleText>Default server</SubtleText>}
                {headerCount > 0 && (
                  <SubtleText>
                    {plural(headerCount, [
                      '# custom header',
                      '# custom headers',
                    ])}
                  </SubtleText>
                )}
              </Column>
              <Row>
                <IconButton
                  title='Edit Server'
                  onClick={() => handleEditServer(server)}
                >
                  <FaPen />
                </IconButton>
                {!isDefaultServer && (
                  <IconButton
                    title='Delete Server'
                    color='alert'
                    onClick={() => handleDeleteServer(server)}
                  >
                    <FaTrash />
                  </IconButton>
                )}
              </Row>
            </ServerItem>
          );
        })}
        {mcpServers.length === 0 && (
          <SubtleText>No MCP servers configured yet.</SubtleText>
        )}
      </ServerList>

      <CreateButton onClick={handleCreateNewServer}>
        <FaPlus title='' />
        <span>Add New Server</span>
      </CreateButton>
      {desktop && (
        <Button subtle onClick={handleOpenImport}>
          Import from other apps
        </Button>
      )}

      <ConfigEditorDialog
        open={!!editingServer}
        title={isCreating ? 'New MCP Server' : 'Edit MCP Server'}
        saveLabel={isCreating ? 'Create Server' : 'Save Changes'}
        canSave={canSaveDraft(editingServer)}
        onSave={handleSaveServer}
        onClosed={handleDialogClosed}
      >
        {editingServer && (
          <ServerForm
            key={editingServer.id}
            server={editingServer}
            onChange={setEditingServer}
          />
        )}
      </ConfigEditorDialog>

      <ConfigEditorDialog
        open={!!importList}
        title='Import MCP servers'
        saveLabel='Import selected'
        canSave={importPicked.length > 0}
        onSave={handleImport}
        onClosed={() => setImportList(null)}
      >
        <Column>
          {importList?.length === 0 && (
            <SubtleText>
              No new servers found in Claude Desktop, Claude Code, Cursor or
              Codex.
            </SubtleText>
          )}
          {importList?.map((c, i) => (
            <CheckboxLabel key={`${c.source}-${c.name}`}>
              <Checkbox
                checked={importPicked.includes(i)}
                onChange={on =>
                  setImportPicked(p =>
                    on ? [...p, i] : p.filter(index => index !== i),
                  )
                }
              />
              <Column gap='0.25rem'>
                <strong>{c.name}</strong>
                <SubtleText>
                  {c.source}: {c.url ?? commandLine(c)}
                </SubtleText>
                {Object.keys(c.env).length > 0 && (
                  <SubtleText>
                    Environment variables: {Object.keys(c.env).join(', ')}
                  </SubtleText>
                )}
              </Column>
            </CheckboxLabel>
          ))}
          {!!importList?.length && (
            <SubtleText>
              A command server runs on this computer with your permissions. Only
              import ones you trust.
            </SubtleText>
          )}
        </Column>
      </ConfigEditorDialog>
    </Column>
  );
};

interface ServerFormProps {
  server: ServerDraft;
  onChange: (server: ServerDraft) => void;
}

const ServerForm = ({ server, onChange }: ServerFormProps) => {
  const nameId = useId();
  const urlId = useId();
  const commandId = useId();
  const argsId = useId();
  const transportId = useId();
  const stdio = server.transport === 'stdio';

  return (
    <Column>
      <Field
        helperAlwaysVisible
        required
        label='Name'
        helper='A friendly name for this MCP server'
        fieldId={nameId}
      >
        <Input
          required
          value={server.name}
          onChange={e => onChange({ ...server, name: e.target.value })}
          placeholder='e.g., my-mcp-server'
          id={nameId}
        />
      </Field>

      <Field
        helperAlwaysVisible
        label='Transport'
        helper='The transport protocol used to communicate with the server'
        fieldId={transportId}
      >
        <BasicSelect
          id={transportId}
          value={server.transport}
          onChange={e =>
            onChange({
              ...server,
              transport: e.target.value as ServerDraft['transport'],
            })
          }
          title='Select transport type'
        >
          <option value='http'>HTTP</option>
          <option value='sse'>SSE</option>
          {(isRunningInTauri() || stdio) && (
            <option value='stdio'>Command on this computer</option>
          )}
        </BasicSelect>
      </Field>

      {stdio ? (
        <>
          <Warning>
            This runs a program on your computer with your permissions. Only add
            commands you trust.
          </Warning>
          <Field
            helperAlwaysVisible
            required
            label='Command'
            helper='The program to start, e.g. npx or uvx'
            fieldId={commandId}
          >
            <Input
              required
              value={server.command}
              onChange={e => onChange({ ...server, command: e.target.value })}
              placeholder='npx'
              id={commandId}
            />
          </Field>
          <Field
            helperAlwaysVisible
            label='Arguments'
            helper='One argument per line'
            fieldId={argsId}
          >
            <TextAreaStyled
              value={server.args}
              rows={3}
              onChange={e => onChange({ ...server, args: e.target.value })}
              placeholder={'-y\n@modelcontextprotocol/server-filesystem'}
              id={argsId}
            />
          </Field>
          <KeyValueField
            label='Environment'
            helper='Optional. Saved values are never shown; leave a value empty to keep the saved one.'
            keepEmpty
            emptyText='No environment variables configured.'
            rowLabel='Environment variable'
            addLabel='Add variable'
            value={server.env}
            onChange={env => onChange({ ...server, env })}
          />
          {server.command.trim() && (
            <SubtleText>
              Will run: <code>{commandLine(toServerCommand(server))}</code>
            </SubtleText>
          )}
        </>
      ) : (
        <>
          <Field
            helperAlwaysVisible
            required
            label='URL'
            helper='The URL where the MCP server can be reached'
            fieldId={urlId}
          >
            <Input
              required
              type='url'
              inputMode='url'
              pattern='https?://.*'
              value={server.url}
              onChange={e => onChange({ ...server, url: e.target.value })}
              placeholder='https://example.com/mcp'
              id={urlId}
            />
          </Field>
          <KeyValueField
            label='Headers'
            helper='Optional HTTP headers to send when connecting to this MCP server'
            emptyText='No custom headers configured.'
            rowLabel='Header'
            addLabel='Add header'
            value={server.headers}
            onChange={headers => onChange({ ...server, headers })}
          />
        </>
      )}
    </Column>
  );
};

const toServerCommand = (draft: ServerDraft) => ({
  command: draft.command.trim(),
  args: draftArgs(draft),
});

interface KeyValueFieldProps {
  label: string;
  helper: string;
  emptyText: string;
  rowLabel: string;
  addLabel: string;
  /** Keep rows whose value is empty (an environment variable with a saved value). */
  keepEmpty?: boolean;
  value: Pairs;
  onChange: (value: Pairs) => void;
}

/** Name and secret value rows, for headers and environment variables. */
const KeyValueField = ({
  label,
  helper,
  emptyText,
  rowLabel,
  addLabel,
  keepEmpty,
  value,
  onChange,
}: KeyValueFieldProps) => {
  const [rows, setRows] = useState<MCPHeaderRow[]>(() => headersToRows(value));

  const update = (next: MCPHeaderRow[]) => {
    setRows(next);
    onChange(
      keepEmpty
        ? Object.fromEntries(
            next.filter(r => r.key.trim()).map(r => [r.key.trim(), r.value]),
          )
        : rowsToHeaders(next),
    );
  };

  const handleChange = (rowId: string, field: 'key' | 'value', text: string) =>
    update(
      rows.map(row => (row.id === rowId ? { ...row, [field]: text } : row)),
    );

  return (
    <Field helperAlwaysVisible label={label} helper={helper} multiInput>
      <HeaderRows>
        {rows.map((row, index) => (
          <HeaderRowContainer key={row.id} fullWidth center>
            <Input
              aria-label={`${rowLabel} ${index + 1} key`}
              value={row.key}
              onChange={e => handleChange(row.id, 'key', e.target.value)}
              placeholder='Name'
            />
            <Input
              aria-label={`${rowLabel} ${index + 1} value`}
              type='password'
              value={row.value}
              onChange={e => handleChange(row.id, 'value', e.target.value)}
              placeholder='Value'
            />
            <IconButton
              title='Remove'
              color='alert'
              onClick={() => update(rows.filter(r => r.id !== row.id))}
            >
              <FaTrash />
            </IconButton>
          </HeaderRowContainer>
        ))}
        {rows.length === 0 && <SubtleText>{emptyText}</SubtleText>}
      </HeaderRows>
      <Button
        subtle
        onClick={() =>
          setRows(r => [...r, { id: generateId(), key: '', value: '' }])
        }
      >
        <FaPlus title='' />
        <span>{addLabel}</span>
      </Button>
    </Field>
  );
};

const Warning = styled.p`
  margin: 0;
  color: ${p => p.theme.colors.alert};
`;

const ServerList = styled.ul`
  list-style: none;
  padding: 0;
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: ${p => p.theme.size()};
`;

const ServerItem = styled.li`
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: ${p => p.theme.size(2)};
  border: 1px solid ${p => p.theme.colors.bg2};
  border-radius: ${p => p.theme.radius};
  background-color: ${p => p.theme.colors.bg};
  margin: 0;
`;

const CreateButton = styled(SkeletonButton)`
  height: 3rem;
`;

const HeaderRows = styled.div`
  display: flex;
  flex-direction: column;
  gap: ${p => p.theme.size(2)};
  margin-bottom: ${p => p.theme.size(2)};
`;

const HeaderRowContainer = styled(Row)`
  align-items: center;
`;

const SubtleText = styled.p`
  margin: 0;
  font-size: 0.875rem;
  color: ${p => p.theme.colors.textLight};
`;
