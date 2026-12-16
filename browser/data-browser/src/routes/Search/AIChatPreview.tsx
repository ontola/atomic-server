import { core, useResource, useResources, useTitle } from '@tomic/react';
import { useChatLogPages } from '@tomic/resource-ui/hooks/useChatLog';
import { Card } from '@tomic/ui/components/Card';
import { styled } from 'styled-components';
import { AIIcon } from '../../components/AI/AIIcon';
import { useStableSubjects } from '../../hooks/useStableSubjects';
import { chatLines } from './aiChatMessages';
import type { ChatLine, ChatMatch } from './chatMatches';

/** Keep the matching words in view even late in a long reply. */
export function ChatExcerpt({
  text,
  query,
  context = 60,
}: {
  text: string;
  query: string;
  context?: number;
}) {
  const needle = query.trim();
  const start = text.toLowerCase().indexOf(needle.toLowerCase());
  if (!needle || start < 0) return <>{text.slice(0, 240)}</>;
  const end = start + needle.length;

  return (
    <>
      {start > context && '…'}
      {text.slice(Math.max(0, start - context), start)}
      <mark>{text.slice(start, end)}</mark>
      {text.slice(end, end + context)}
      {end + context < text.length && '…'}
    </>
  );
}

export function AIChatPreview({
  subject,
  match,
  query,
}: {
  subject: string;
  match?: ChatMatch;
  query: string;
}) {
  const resource = useResource(subject);
  const [title] = useTitle(resource);
  const lines = match?.hit ? [match.hit] : match?.recent;

  return (
    <Preview data-testid='ai-chat-preview' about={subject}>
      <Heading>
        <AIIcon />
        {title || 'Untitled Chat'}
      </Heading>
      {lines ? (
        lines.map(line => (
          <PreviewLine
            key={line.id}
            line={line}
            query={match?.hit ? query : ''}
          />
        ))
      ) : (
        <RecentLines
          subject={subject}
          drive={
            resource.get('https://atomicdata.dev/properties/drive') as
              | string
              | undefined
          }
        />
      )}
    </Preview>
  );
}

// Recents have no text query, so read only the selected chat's latest page.
function RecentLines({ subject, drive }: { subject: string; drive?: string }) {
  const { pages } = useChatLogPages(core.properties.parent, subject, drive);
  const resources = useResources(useStableSubjects(pages.slice(-2)));
  const lines = chatLines(
    [...resources.values()].filter(page => !page.loading && !page.error),
  );

  return (
    <>
      {lines
        .slice(0, 2)
        .reverse()
        .map(line => (
          <PreviewLine key={line.id} line={line} query='' />
        ))}
    </>
  );
}

function PreviewLine({ line, query }: { line: ChatLine; query: string }) {
  return (
    <Line>
      <strong>{line.role === 'user' ? 'You' : 'AI'}</strong>
      <div>
        <ChatExcerpt text={line.text} query={query} context={95} />
      </div>
    </Line>
  );
}

const Preview = styled(Card)`
  overflow-wrap: anywhere;
  mark {
    background: ${p => p.theme.colors.main}22;
    color: inherit;
  }
`;

const Heading = styled.h2`
  display: flex;
  align-items: center;
  gap: 0.5rem;
  margin: 0;
  color: ${p => p.theme.colors.main};
  font-size: 1.15rem;
  svg {
    flex-shrink: 0;
  }
`;

const Line = styled.div`
  margin-top: 0.75rem;
  font-size: 0.875rem;
  line-height: 1.4;

  strong {
    color: ${p => p.theme.colors.textLight};
    font-size: 0.75rem;
  }
  div {
    white-space: pre-line;
    overflow: hidden;
    display: -webkit-box;
    -webkit-line-clamp: 5;
    -webkit-box-orient: vertical;
  }
`;
