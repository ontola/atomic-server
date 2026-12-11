import { styled } from 'styled-components';
import type { JSX } from 'react';
import type { DriveHostingKind } from '../../helpers/managed/driveHostingState';

/** Where a drive is hosted: a coloured dot and a short label, explained in
 *  its tooltip. The drive picker, the Drives settings and the drive page all
 *  show this one. */
export function HostingTag({
  hosting,
}: {
  hosting: { kind: DriveHostingKind; label: string; hint: string };
}): JSX.Element {
  return (
    <Tag title={hosting.hint} data-testid='drive-hosting-tag'>
      <Dot $kind={hosting.kind} aria-hidden />
      {hosting.label}
    </Tag>
  );
}

const Tag = styled.span`
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  font-size: 0.75rem;
  color: ${p => p.theme.colors.textLight};
  white-space: nowrap;
`;

const Dot = styled.span<{ $kind: DriveHostingKind }>`
  display: inline-block;
  width: 0.5rem;
  height: 0.5rem;
  border-radius: 50%;
  background-color: ${p =>
    ({
      server: p.theme.colors.success,
      remote: p.theme.colors.main,
      local: p.theme.colors.textLight,
      problem: p.theme.colors.warning,
    })[p.$kind]};
`;
