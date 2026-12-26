import { resourceTheme } from '../../../theme.js';
import { dataBrowser, useResource, type Server } from '@tomic/react';
import { styled } from 'styled-components';
import { ErrorBoundary } from '../../ErrorBoundary.js';
import { isProfilePicture } from '../../../helpers/profilePicture.js';
import { FilePreviewThumbnail } from '../../../views/File/FilePreviewThumbnail.js';

interface FilePickerItemProps {
  subject: string;
  onClick?: () => void;
  allowedMimes?: Set<string>;
  /** Show nothing when it is somebody's profile picture. */
  hideProfilePicture?: boolean;
}

export function FilePickerItem({
  subject,
  allowedMimes,
  hideProfilePicture,
  onClick,
}: FilePickerItemProps): React.JSX.Element | null {
  const resource = useResource<Server.File>(subject);

  const isAllowed = allowedMimes?.has(resource.props.mimetype ?? '') ?? true;

  if (resource.error) {
    return (
      <ItemWrapper disabled>
        <ItemCard></ItemCard>
        <span>Resource not found</span>
      </ItemWrapper>
    );
  }

  if (resource.loading) {
    return <div>loading</div>;
  }

  if (
    hideProfilePicture &&
    isProfilePicture(
      resource.getClasses(),
      resource.get(dataBrowser.properties.about) as string | undefined,
    )
  ) {
    return null;
  }

  return (
    <ErrorBoundary FallBackComponent={ItemError}>
      <ItemWrapper onClick={onClick} disabled={!isAllowed}>
        <ItemCard>
          <FilePreviewThumbnail resource={resource} />
        </ItemCard>
        <span>{resource.title}</span>
      </ItemWrapper>
    </ErrorBoundary>
  );
}

const ItemCard = styled.div`
  background-color: ${p => resourceTheme(p.theme).colors.bg1};
  border-radius: ${p => resourceTheme(p.theme).radius};
  overflow: hidden;
  box-shadow: var(--shadow), var(--interaction-shadow);
  border: 1px solid ${p => resourceTheme(p.theme).colors.bg2};
  height: 100%;
  width: 100%;
  touch-action: none;
  pointer-events: none;
  user-select: none;
  transition:
    border 0.1s ease-in-out,
    box-shadow 0.1s ease-in-out;
`;

const ItemWrapper = styled.button`
  appearance: none;
  text-align: start;
  border: none;
  padding: 0;
  background-color: transparent;
  --shadow:
    0px 0.7px 1.3px rgba(0, 0, 0, 0.06), 0px 1.8px 3.2px rgba(0, 0, 0, 0.043),
    0px 3.4px 6px rgba(0, 0, 0, 0.036), 0px 6px 10.7px rgba(0, 0, 0, 0.03),
    0px 11.3px 20.1px rgba(0, 0, 0, 0.024), 0px 27px 48px rgba(0, 0, 0, 0.017);
  --interaction-shadow: 0px 0px 0px 0px
    ${p => resourceTheme(p.theme).colors.main};
  --card-banner-height: 0px;
  display: flex;
  gap: 0.5rem;
  flex-direction: column;
  align-items: center;
  outline: none;
  text-decoration: none;
  color: ${p => resourceTheme(p.theme).colors.text1};
  width: 100%;
  aspect-ratio: 1 / 1;

  &:not(:disabled):is(:hover, :focus-visible) ${ItemCard} {
    --interaction-shadow: 0px 0px 0px 1px
      ${p => resourceTheme(p.theme).colors.main};
    border: 1px solid ${p => resourceTheme(p.theme).colors.main};
  }

  &:not(:disabled):is(:hover, :focus-visible) {
    cursor: pointer;
    color: ${p => resourceTheme(p.theme).colors.main};
  }

  &:disabled {
    opacity: 0.3;
  }
`;

interface ItemErrorProps {
  error: Error;
}

const ItemError: React.FC<ItemErrorProps> = ({ error }) => {
  return <ItemErrorWrapper>{error.message}</ItemErrorWrapper>;
};

const ItemErrorWrapper = styled.div`
  color: ${p => resourceTheme(p.theme).colors.alert};
  text-align: center;
`;
