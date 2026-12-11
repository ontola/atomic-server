import { styled } from 'styled-components';
import type { JSX } from 'react';
import type { DriveHostingKind } from '../../helpers/managed/driveHostingState';

/** Where a drive is hosted: a short label, explained in its tooltip. The drive
 *  picker, the Drives settings and the drive page all show this one. */
export function HostingTag({
  hosting,
}: {
  hosting: { kind: DriveHostingKind; label: string; hint: string };
}): JSX.Element {
  return (
    <Tag title={hosting.hint} data-testid='drive-hosting-tag'>
      {hosting.label}
    </Tag>
  );
}

const Tag = styled.span`
  display: inline-flex;
  align-items: center;
  font-size: 0.75rem;
  color: ${p => p.theme.colors.textLight};
  white-space: nowrap;
`;
