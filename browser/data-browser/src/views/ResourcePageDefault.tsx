import {
  useCreatedBy,
  useCreatedAt,
  useCanWrite,
  useResource,
  useTitle,
  core,
  type Resource,
} from '@tomic/react';
import { lazy, useState } from 'react';
import { useIsTaskRow } from '@tomic/resource-ui/hooks/useTaskDone';
import { styled } from 'styled-components';
import AllProps from '@tomic/resource-ui/components/AllProps';
import { AtomicLink } from '@tomic/resource-ui/components/AtomicLink';
import { useItemTask } from '../components/MyTasks/useTaskLink';
import { ClassDetail } from '../components/ClassDetail';
import { ContainerNarrow } from '../components/Containers';
import { ResourcePageProps } from './ResourcePage';
import { CommitDetail } from '../components/CommitDetail';
import { Details } from '../components/Detail';
import { EditableTitle } from '@tomic/resource-ui/components/EditableTitle';
import {
  AffordanceRow,
  IconPickerDialog,
  ResourceCoverImage,
  TitleDecorationAffordances,
} from '@tomic/resource-ui/components/ResourceDecorations';
import { useInlineTitleAffordances } from '@tomic/resource-ui/hooks/useInlineTitleAffordances';
import { SHOWN_ELSEWHERE_PROPS } from '@tomic/resource-ui/helpers/hiddenProperties';
import { FaPencil } from 'react-icons/fa6';
import { TaskTitle } from '../components/MyTasks/TaskTitle';
import { Button } from '@tomic/ui/components/Button';
import { Column, Row } from '@tomic/ui/components/Row';
import { useNavigateWithTransition } from '../hooks/useNavigateWithTransition';
import { editURL } from '../helpers/navigation';

import type { JSX } from 'react';

const TaskFields = lazy(() => import('../components/MyTasks/TaskFields'));

/**
 * The properties that are shown in an alternative, custom way in default views
 * (cards, class and agent pages): the page's own list, plus the description
 * those views show as a paragraph.
 */
export const defaultHiddenProps = [
  ...SHOWN_ELSEWHERE_PROPS,
  core.properties.description,
];

/**
 * The Resource view that is used when no specific one fits better. It lists most
 * properties.
 */
export function ResourcePageDefault({
  resource,
}: ResourcePageProps): JSX.Element {
  const isTask = useIsTaskRow(resource);
  const createdBy = useCreatedBy(resource);
  const createdAt = useCreatedAt(resource);
  const inlineAffordances = useInlineTitleAffordances();
  const [iconPickerOpen, setIconPickerOpen] = useState<boolean>();

  const itemTask = useItemTask(resource);

  if (itemTask) {
    return (
      <ContainerNarrow>
        <Column gap='1.25rem'>
          <TaskTitle resource={resource}>
            <h1>{itemTask.title}</h1>
          </TaskTitle>
          <TaskFields
            resource={resource}
            partOf={
              itemTask.linkTo && (
                <AtomicLink path={itemTask.path}>
                  <ResourceTitle subject={itemTask.linkTo} />
                </AtomicLink>
              )
            }
          />
        </Column>
      </ContainerNarrow>
    );
  }

  if (isTask) {
    return (
      <>
        <ResourceCoverImage resource={resource} />
        <ContainerNarrow>
          <Column gap='1.25rem'>
            <TaskTitle resource={resource}>
              <EditableTitle resource={resource} />
            </TaskTitle>
            <TaskFields resource={resource}>
              <EditResourceButton resource={resource} />
            </TaskFields>
          </Column>
        </ContainerNarrow>
      </>
    );
  }

  return (
    <>
      <ResourceCoverImage resource={resource} />
      <ContainerNarrow>
        <Column>
          <Header>
            <Row justify='space-between' align='flex-start'>
              <EditableTitle resource={resource} />
              <EditResourceButton resource={resource} />
            </Row>
            <CompactDetails>
              <ClassDetail resource={resource} />
              <CommitDetail createdAt={createdAt} createdBy={createdBy} short />
              {/* On the class line, revealed on hover, so they never take a
                  line of their own. Touch screens have them in the menu. */}
              {inlineAffordances && (
                <TitleDecorationAffordances
                  resource={resource}
                  onPickIcon={() => setIconPickerOpen(true)}
                />
              )}
            </CompactDetails>
          </Header>
          {/* The same list as the row dialog over a table. */}
          <AllProps
            resource={resource}
            except={SHOWN_ELSEWHERE_PROPS}
            editable
            columns
            labelByName
          />
        </Column>
      </ContainerNarrow>
      {iconPickerOpen !== undefined && (
        <IconPickerDialog
          resource={resource}
          show={iconPickerOpen}
          onShowChange={setIconPickerOpen}
        />
      )}
    </>
  );
}

function ResourceTitle({ subject }: { subject: string }) {
  const [title] = useTitle(useResource(subject));

  return <>{title}</>;
}

const Header = styled(Column)`
  gap: ${p => p.theme.size(2)};

  &:hover ${AffordanceRow} {
    opacity: 1;
  }
`;

/** Opens the edit form of a resource. Renders nothing without write rights. */
export function EditResourceButton({
  resource,
}: {
  resource: Resource;
}): JSX.Element | null {
  const canEdit = useCanWrite(resource);
  const navigate = useNavigateWithTransition();

  if (!canEdit) {
    return null;
  }

  return (
    <EditButton ghost onClick={() => navigate(editURL(resource.subject))}>
      <FaPencil aria-hidden /> Edit
    </EditButton>
  );
}

/** Never let a long/wrapped title squash the Edit button down to nothing. */
const EditButton = styled(Button)`
  flex-shrink: 0;
`;

/** `Details`' shared `space-between` reads badly with only 2 children once
 *  they wrap on narrow screens (big uneven gaps) — this page wants a
 *  compact, left-aligned row instead. Local override: `Details` is also
 *  used by MessageCard/MessagePage, where space-between is intentional. */
const CompactDetails = styled(Details)`
  justify-content: flex-start;
  gap: ${p => p.theme.size(4)};
`;
