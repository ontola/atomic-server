import { Suspense, type JSX } from 'react';
import { useInView } from 'react-intersection-observer';
import {
  useString,
  useResource,
  useTitle,
  core,
  server,
  dataBrowser,
  collections,
  commits,
  useArray,
  ai,
  conversations,
  useStore,
} from '@tomic/react';
import AllProps from '@tomic/resource-ui/components/AllProps';
import { AtomicLink } from '@tomic/resource-ui/components/AtomicLink';
import { Card } from '../../components/Card';
import CollectionCard from './CollectionCard';
import { ErrorLook } from '../../components/ErrorLook';
import { ValueForm } from '../../components/forms/ValueForm';
import FileCard from '../File/FileCard';
import { defaultHiddenProps } from '../ResourcePageDefault';
import { MessageCard } from './MessageCard';
import { CardViewProps, CardViewPropsBase } from './CardViewProps';
import { ElementCard } from './ElementCard';
import { ArticleCard } from '../Article';
import { styled } from 'styled-components';
import { HideInPrint } from '@tomic/ui/components/HideInPrint';
import { Column } from '@tomic/ui/components/Row';
import { ResourceContextMenu } from '../../components/ResourceContextMenu';
import { ResourceCardLayout } from './ResourceCardLayout';
import { ResourceCardTitle } from './ResourceCardTitle';
import { AIChatContentCard } from './AIChatContentCard';
import { DocumentV2Card } from './DocumentV2Card';
import { FolderCard } from './FolderCard';
import { Spinner } from '../../components/Spinner';
import { useMemberNames } from '../Conversation/ConversationTitle';
import { chatPreviewText } from '../../routes/Search/loadedMessageTexts';
import { textSnippet } from '../../helpers/tasks/myTasks';
import { useTaskDetails } from '@tomic/resource-ui/hooks/useTaskDetails';

interface ResourceCardProps extends CardViewPropsBase {
  searchQuery?: string;
  /** The subject URL - the identifier of the resource. */
  subject: string;
}

/** Mount the preview on first sight and keep it when it scrolls off screen. */
function ResourceCard(
  props: ResourceCardProps &
    JSX.IntrinsicElements['div'] & { className?: string },
): JSX.Element {
  const { initialInView, className, searchQuery, ...rest } = props;

  const { ref, inView } = useInView({
    triggerOnce: true,
    skip: initialInView,
  });

  return (
    <Suspense>
      <Card {...rest} ref={ref} about={props.subject} className={className}>
        {initialInView || inView ? (
          <ResourceCardInner {...rest} searchQuery={searchQuery} />
        ) : (
          <>
            <h2>
              <AtomicLink subject={props.subject}>{props.subject}</AtomicLink>
            </h2>
            <p>Resource is loading...</p>
          </>
        )}
      </Card>
    </Suspense>
  );
}

/**
 * The expensive view logic for a default Resource. This should only be rendered
 * if the card is in the viewport
 */
function ResourceCardInner(props: ResourceCardProps): JSX.Element {
  const { subject } = props;
  const resource = useResource(subject);
  const [title] = useTitle(resource);
  const [classes] = useArray(resource, core.properties.isA);

  if (resource.loading) {
    return <Spinner size='1.5rem' />;
  }

  if (resource.error) {
    return (
      <ErrorLook>
        <AtomicLink subject={subject}>
          <h2>{title}</h2>
        </AtomicLink>
        {resource.error.message}
      </ErrorLook>
    );
  }

  // Conversations also have the Drive class. Preview their members, keeping
  // sealed messages and internal drive properties out of the card.
  if (classes.includes(conversations.classes.conversation))
    return <ConversationCard resource={resource} />;

  // Keep the full property list for resources with several classes.
  const klass = classes.length === 1 ? classes[0] : undefined;

  switch (klass) {
    case collections.classes.collection:
      return <CollectionCard resource={resource} {...props} />;
    case server.classes.file:
      return <FileCard resource={resource} {...props} />;
    case dataBrowser.classes.message:
      return <MessageCard resource={resource} {...props} />;
    case dataBrowser.classes.paragraph:
      return <ElementCard resource={resource} {...props} />;
    case dataBrowser.classes.article:
      return <ArticleCard resource={resource} {...props} />;
    case ai.classes.textPart:
      return <AIChatContentCard resource={resource} {...props} />;
    case ai.classes.aiChat:
      return <AIChatCard resource={resource} query={props.searchQuery} />;
    case dataBrowser.classes.documentV2:
      return <DocumentV2Card resource={resource} />;
    case dataBrowser.classes.meeting:
      return <DocumentV2Card resource={resource} meeting />;
    case dataBrowser.classes.folder:
      return <FolderCard resource={resource} {...props} />;
    default:
      return props.searchQuery === undefined ? (
        <ResourceCardDefault resource={resource} {...props} />
      ) : (
        <SearchResultCard resource={resource} {...props} />
      );
  }
}

function ConversationCard({ resource }: CardViewProps) {
  const members = useMemberNames(resource);

  return (
    <ResourceCardLayout
      resource={resource}
      alternateTitle={members.join(', ') || 'Only you'}
    />
  );
}

function AIChatCard({ resource, query }: CardViewProps & { query?: string }) {
  const store = useStore();
  const message = chatPreviewText(store, resource.subject, query);

  return (
    <ResourceCardLayout resource={resource}>
      {textSnippet(message, 300)}
    </ResourceCardLayout>
  );
}

/** A task found by a search shows what My tasks does, not all its fields. */
function SearchResultCard(props: CardViewProps) {
  const { resource } = props;
  const task = useTaskDetails([resource.subject]).get(resource.subject);

  if (!task) return <ResourceCardDefault {...props} />;

  return (
    <Column gap='0.5rem'>
      <ResourceCardTitle resource={resource} wrapItems={false}>
        <HideInPrint>
          <ResourceContextMenu simple subject={resource.subject} />
        </HideInPrint>
      </ResourceCardTitle>
      {task.text && <TaskText>{task.text}</TaskText>}
    </Column>
  );
}

/**
 * Bookkeeping a reader of a card (a record embedded in a document, say) has no
 * use for: when and where the resource was made, and its position in a table.
 */
const cardHiddenProps = [
  ...defaultHiddenProps,
  commits.properties.createdAt,
  dataBrowser.properties.icon,
  dataBrowser.properties.sortOrder,
  'https://atomicdata.dev/properties/drive',
];

export function ResourceCardDefault({
  resource,
  small,
  readOnly,
}: CardViewProps & { readOnly?: boolean }): JSX.Element {
  const [isA] = useArray(resource, core.properties.isA);
  const isAResource = useResource(isA[0]);
  // Not its title: that is the subject for a class this device lacks.
  const [className] = useString(isAResource, core.properties.name);
  const [shortname] = useString(isAResource, core.properties.shortname);
  // resource.title can be the description, which has its own field below.
  const [title] = useTitle(resource);
  const [description] = useString(resource, core.properties.description);

  return (
    <ResourceCardLayout
      resource={resource}
      alternateTitle={title}
      menuLabel={readOnly ? undefined : <span>{className ?? shortname}</span>}
      showTags
    >
      {/* Without a description there is nothing to show; an empty form field
       * here reads as a stray "Empty" line above the real properties. */}
      {description && (
        <DescriptionWrapper>
          {readOnly ? (
            description
          ) : (
            <ValueForm
              resource={resource}
              propertyURL={core.properties.description}
            />
          )}
        </DescriptionWrapper>
      )}
      {!small && (
        <AllProps
          basic
          labelByName
          resource={resource}
          except={cardHiddenProps}
          editable={!readOnly}
        />
      )}
    </ResourceCardLayout>
  );
}

export default ResourceCard;

const TaskText = styled.p`
  margin: 0;
  color: ${p => p.theme.colors.textLight};
`;

const DescriptionWrapper = styled.div`
  max-height: 10rem;
  overflow: hidden;
`;
