import styled from 'styled-components';
import { StreamedMarkdown } from './StreamedMarkdown';

const MessageWrapper = styled.div`
  border-radius: ${p => p.theme.radius};
  width: 100%;
  min-width: 0;

  /* Markdown paragraph spacing belongs between blocks, not after the reply. */
  & > div > :last-child {
    margin-bottom: 0;
  }
  padding-block: ${p => p.theme.size()};

  @media (max-width: 600px) {
    padding-block: 0.25rem;
  }
`;

export const BasicMessage = ({
  text,
  streaming,
}: {
  text: string;
  streaming?: boolean;
}) => {
  return (
    <MessageWrapper data-testid='ai-message-text'>
      <StreamedMarkdown
        streaming={streaming}
        markExternalLinks
        // A reply can carry an image address nobody here chose; loading it
        // would contact that host just by showing the message.
        remoteImages='link'
        text={text}
      />
    </MessageWrapper>
  );
};
