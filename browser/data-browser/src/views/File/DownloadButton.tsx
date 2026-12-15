import { FaDownload } from 'react-icons/fa6';
import { styled } from 'styled-components';
import { Button } from '@tomic/ui/components/Button';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import { displayFileSize } from './displayFileSize';

interface DownloadButtonProps {
  file: { downloadFile: () => void; bytes?: number };
  compact?: boolean;
}

export function DownloadButton({
  file: { downloadFile, bytes },
  compact,
}: DownloadButtonProps) {
  const title =
    bytes === undefined
      ? 'Download file'
      : `Download file (${displayFileSize(bytes)})`;

  if (compact) {
    return (
      <IconButton
        title={title}
        type='button'
        color='main'
        onClick={downloadFile}
      >
        <FaDownload />
      </IconButton>
    );
  }

  return (
    <StyledButton onClick={downloadFile} title={title}>
      <FaDownload />
      <span>Download</span>
    </StyledButton>
  );
}

const StyledButton = styled(Button)`
  view-transition-name: download-button;
`;
