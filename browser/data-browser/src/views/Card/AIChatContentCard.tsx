import { Ai, useResource } from '@tomic/react';
import type { CardViewProps } from './CardViewProps';
import { ResourceCardLayout } from './ResourceCardLayout';
import Markdown from '../../components/datatypes/Markdown';

export const AIChatContentCard: React.FC<CardViewProps> = ({ resource }) => {
  const message = useResource<Ai.AiMessage>(resource.props.parent);
  const chat = useResource<Ai.AiChat>(message.props.parent);

  return (
    <ResourceCardLayout resource={chat} menuLabel={<span>ai-chat</span>}>
      <Markdown
        markExternalLinks
        maxLength={1000}
        renderGFM
        text={resource.props.description ?? ''}
      />
    </ResourceCardLayout>
  );
};
