import { Resource, useTitle } from '@tomic/react';

import { AtomicLink } from './AtomicLink.js';
import { styled } from 'styled-components';

import type { JSX } from 'react';

interface PageTitleProps {
  /** Put in front of the subject's name */
  prefix?: string;
  alternateTitle?: string;
  resource: Resource;
  /** Renders the Resources title as a clickable link */
  link?: boolean;
}

/**
 * An H1 heading title with the subject's name. Optionally makes it a clickable
 * link or adds a prefix. Use `EditableTitle` if you need editing capabilities.
 */
export function Title({
  resource,
  prefix,
  alternateTitle,
  link,
}: PageTitleProps): JSX.Element {
  const [name] = useTitle(resource);
  const title = alternateTitle ?? name;

  return (
    <H1>
      {prefix && `${prefix} `}
      {link ? (
        <AtomicLink subject={resource.subject}>{title}</AtomicLink>
      ) : (
        title
      )}
    </H1>
  );
}

const H1 = styled.h1`
  margin-bottom: 0;
`;
