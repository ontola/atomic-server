import { useState, useEffect, type JSX } from 'react';
import { styled } from 'styled-components';
import Markdown from '../../components/datatypes/Markdown.js';
import { normalizedMimeType } from './fileTypeUtils.js';

interface TextPreviewProps {
  downloadUrl: string;
  mimeType: string;
  className?: string;
  nestedInLink?: boolean;
  /** For Markdown, see `Markdown`. */
  remoteImages?: 'load' | 'link';
}

export function TextPreview(props: TextPreviewProps): JSX.Element {
  return (
    <TextContent key={`${props.downloadUrl}:${props.mimeType}`} {...props} />
  );
}

function TextContent({
  downloadUrl,
  mimeType,
  className,
  nestedInLink = false,
  remoteImages,
}: TextPreviewProps) {
  const [data, setData] = useState<string | null>();

  useEffect(() => {
    if (!downloadUrl) return;

    const controller = new AbortController();
    const { signal } = controller;

    fetch(downloadUrl, {
      credentials: 'include',
      headers: { Accept: mimeType },
      signal,
    })
      .then(response => (response.ok ? response.text() : null))
      .catch(() => null)
      .then(text => {
        if (!signal.aborted) setData(text);
      });

    return () => controller.abort();
  }, [downloadUrl, mimeType]);

  if (data === undefined) {
    return (
      <div className={className} role='status'>
        Loading...
      </div>
    );
  }

  if (data === null) {
    return <div className={className}>Could not display file preview.</div>;
  }

  // A thumbnail only shows the first few lines. Never nest a Read more
  // button inside the link or file picker button that opens the file.
  const text = nestedInLink ? data.slice(0, 1000) : data;

  if (normalizedMimeType(mimeType) === 'text/markdown') {
    return (
      <div className={className}>
        <Markdown
          text={text}
          nestedInLink={nestedInLink}
          remoteImages={remoteImages}
        />
      </div>
    );
  }

  return <Wrapper className={className}>{text}</Wrapper>;
}

const Wrapper = styled.pre`
  white-space: pre-wrap;
  overflow-wrap: anywhere;
`;
