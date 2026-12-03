import { styled } from 'styled-components';
import toast from 'react-hot-toast';
import { FaCopy } from 'react-icons/fa6';
import { Button } from '@tomic/ui/components/Button';
import { Column, Row } from '@tomic/ui/components/Row';
import { getLocalServerOrigin } from '../../helpers/tauri';

const README =
  'https://github.com/ontola/atomic-server/tree/develop/browser/mcp';

const copy = async (text: string) => {
  try {
    await navigator.clipboard.writeText(text);
    toast.success('Copied');
  } catch {
    toast.error('Could not copy. Select the text and copy it by hand.');
  }
};

/**
 * Desktop only: how other agents on this computer (Codex, Claude Code, Cursor)
 * reach the node inside this app, which already serves `/mcp`. Nothing is set
 * up here: the first connection opens the approval screen.
 */
export const LetAgentsUseAtomic = () => {
  const origin = getLocalServerOrigin();
  const url = `${origin}/mcp`;
  const bridge = JSON.stringify(
    {
      mcpServers: {
        atomic: {
          command: 'npx',
          args: ['-y', '@tomic/mcp'],
          env: { ATOMIC_SERVER_URL: origin },
        },
      },
    },
    null,
    2,
  );

  return (
    <Column>
      <p>
        Other agents on this computer can read your drives through Atomic at{' '}
        <code>{url}</code>. The first time one connects, an approval screen
        opens in this app where you pick which drives it may reach and whether
        it may only read or also edit. You can revoke it at any time under
        Connected apps in your account settings.{' '}
        <a href={README} target='_blank' rel='noreferrer'>
          How it works
        </a>
      </p>
      <CopyRow label='Codex' text={`codex mcp add atomic --url ${url}`} />
      <CopyRow
        label='Claude Code'
        text={`claude mcp add --transport http atomic ${url}`}
      />
      <CopyRow label='Cursor and Claude Desktop (mcpServers)' text={bridge} />
    </Column>
  );
};

const CopyRow = ({ label, text }: { label: string; text: string }) => (
  <Column gap='0.25rem'>
    <strong>{label}</strong>
    <Row center gap='1ch'>
      <Snippet>{text}</Snippet>
      <Button subtle onClick={() => copy(text)} title='Copy'>
        <FaCopy />
      </Button>
    </Row>
  </Column>
);

const Snippet = styled.pre`
  flex: 1;
  margin: 0;
  padding: ${p => p.theme.size(2)};
  overflow-x: auto;
  font-size: 0.875rem;
  background-color: ${p => p.theme.colors.bg1};
  border-radius: ${p => p.theme.radius};
`;
