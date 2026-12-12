import type { JSX, PropsWithChildren } from 'react';
import type { Resource } from '@tomic/react';
import { HideInPrint } from '@tomic/ui/components/HideInPrint';
import { Column, Row } from '@tomic/ui/components/Row';
import { ResourceContextMenu } from '@components/ResourceContextMenu';
import { SimpleTagBar } from '@components/Tag/TagBar';
import { ResourceCardTitle } from './ResourceCardTitle';

type ResourceCardLayoutProps = PropsWithChildren<{
  resource: Resource;
  alternateTitle?: string;
  /** Omit the label for title-only cards without a resource menu. */
  menuLabel?: JSX.Element;
  action?: JSX.Element;
  showTags?: boolean;
}>;

/** The title link, menu and tags all belong to the same resource. */
export function ResourceCardLayout({
  resource,
  alternateTitle,
  menuLabel,
  action,
  showTags,
  children,
}: ResourceCardLayoutProps) {
  return (
    <Column gap='0.5rem'>
      <ResourceCardTitle resource={resource} alternateTitle={alternateTitle}>
        {action && <HideInPrint>{action}</HideInPrint>}
        {menuLabel && (
          <Row center gap='1ch'>
            {menuLabel}
            <HideInPrint>
              <ResourceContextMenu simple subject={resource.subject} />
            </HideInPrint>
          </Row>
        )}
      </ResourceCardTitle>
      {showTags && <SimpleTagBar small resource={resource} />}
      {children}
    </Column>
  );
}
