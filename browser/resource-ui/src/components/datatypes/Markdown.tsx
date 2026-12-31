import { resourceTheme } from '../../theme.js';
import ReactMarkdown, { Components, defaultUrlTransform } from 'react-markdown';
import { styled } from 'styled-components';
import remarkBreaks from 'remark-breaks';
import { Button } from '@tomic/ui/components/Button';
import { truncateMarkdown, type CutLength } from '../../helpers/markdown.js';
import { tryExpandRef } from '@tomic/react';
import { FC, useState } from 'react';
import { AtomicLink, AtomicLinkProps } from '../AtomicLink.js';
import { isAtomicIdentifier, isOwnServerUrl, useStore } from '@tomic/react';
import { Mention, PlainMention } from './markdown/MarkdownMention.js';
import { addFieldsIf, addIf } from '../../helpers/addIf.js';
import { diffComponents } from './markdown/MarkdownDiff.js';
import { REMARK_PLUGINS } from './markdown/remarkPlugins.js';
import { useRehypeKatex } from './markdown/useRehypeKatex.js';

type Props = {
  text: string;
  /**
   * Treat single newlines inside paragraphs as hard breaks (like GitHub).
   * Use for diff output so line breaks match the source.
   */
  preserveLineBreaks?: boolean;
  /**
   * If this is set, and the markdown is more characters than this number, the
   * text will be truncated and a button will be shown. `null` shows it whole.
   */
  maxLength?: CutLength | null;
  className?: string;
  nestedInLink?: boolean;
  markExternalLinks?: boolean;
  /**
   * What to do with an image hosted somewhere else. `load` (the default) shows
   * it, like any document does. `link` shows its address as a link instead, so
   * nothing is requested until the reader follows it. Use `link` for text the
   * reader did not write or choose, such as an assistant's reply. Images of
   * this app and its server are shown either way.
   */
  remoteImages?: 'load' | 'link';
  /** Show a mention by the label in the text, without reading the resource. */
  plainMentions?: boolean;
};

const disableElementsInLink = ['a'];

/**
 * A link in a Markdown value. A link to a resource by its subject
 * (`[Plan](atomic:…)`) opens it in the app: the browser can't open such a
 * scheme itself. Other links stay plain anchors.
 */
const MarkdownLink = ({
  children: linkChildren,
  node: _node,
  ...props
}: React.AnchorHTMLAttributes<HTMLAnchorElement> & { node?: unknown }) => {
  if (props.href && isAtomicIdentifier(props.href)) {
    const { href, ...rest } = props;

    return (
      <AtomicLink subject={href} {...(rest as AtomicLinkProps)}>
        {linkChildren}
      </AtomicLink>
    );
  }

  return <a {...props}>{linkChildren}</a>;
};

const ExternalLinkComponent = ({
  children: linkChildren,
  href: rawHref,
  ...props
}: React.AnchorHTMLAttributes<HTMLAnchorElement>) => {
  // AI messages link resources via short `#refs`; expand to the full subject.
  const href = rawHref ? (tryExpandRef(rawHref) ?? rawHref) : rawHref;

  // Links to atomic subjects navigate in-app; a plain anchor would trigger
  // a full page (re)load. Everything else stays a regular external link.
  if (href && isAtomicIdentifier(href)) {
    return (
      <AtomicLink subject={href} {...(props as AtomicLinkProps)}>
        {linkChildren}
      </AtomicLink>
    );
  }

  return (
    <AtomicLink href={href} {...(props as AtomicLinkProps)}>
      {linkChildren}
    </AtomicLink>
  );
};

/** Whether showing the image at `src` asks only this app or its own server. */
export function isLocalImageSource(
  src: string,
  serverUrl: string | undefined,
): boolean {
  if (/^(blob:|data:image\/)/i.test(src)) return true;

  let url: URL;

  try {
    url = new URL(src, window.location.href);
  } catch {
    return false;
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;

  return isOwnServerUrl(url.href, serverUrl);
}

/** An image that is only loaded from this app or its own server. */
const LocalOnlyImage = ({
  src,
  alt,
  title,
}: React.ImgHTMLAttributes<HTMLImageElement>) => {
  const store = useStore();

  if (typeof src !== 'string' || !src) return null;

  if (isLocalImageSource(src, store.getServerUrl())) {
    return <img src={src} alt={alt} title={title} />;
  }

  return <AtomicLink href={src}>{src}</AtomicLink>;
};

/** Renders a markdown value */
const Markdown: FC<Props> = ({
  text,
  preserveLineBreaks = false,
  maxLength = 5000,
  className,
  nestedInLink = false,
  markExternalLinks = false,
  remoteImages = 'load',
  plainMentions = false,
}) => {
  const [collapsed, setCollapsed] = useState(true);
  const rehypeKatex = useRehypeKatex(text);

  if (!text) {
    return null;
  }

  const cut = collapsed && maxLength !== null && text.length > maxLength;

  return (
    <MarkdownWrapper className={className}>
      <ReactMarkdown
        remarkPlugins={[
          ...addIf(preserveLineBreaks, remarkBreaks),
          ...REMARK_PLUGINS,
        ]}
        rehypePlugins={rehypeKatex ? [rehypeKatex] : []}
        // The default transform strips unknown protocols, which would turn
        // links to atomic subjects (did:...) into dead anchors.
        urlTransform={url =>
          isAtomicIdentifier(url) ? url : defaultUrlTransform(url)
        }
        disallowedElements={nestedInLink ? disableElementsInLink : undefined}
        components={
          {
            mention: plainMentions ? PlainMention : Mention,
            a: markExternalLinks ? ExternalLinkComponent : MarkdownLink,
            ...addFieldsIf(remoteImages === 'link', {
              img: LocalOnlyImage,
            }),
            ...diffComponents,
            // ReactMarkdowns typing only allows existing html elements but our plugin creates a new type. It works fine, the types are just too strict.
          } as unknown as Components
        }
      >
        {cut ? truncateMarkdown(text, maxLength) : text}
      </ReactMarkdown>
      {cut && (
        <Button subtle onClick={() => setCollapsed(false)}>
          {'Read more'}
        </Button>
      )}
    </MarkdownWrapper>
  );
};

const MarkdownWrapper = styled.div`
  width: 100%;
  overflow-x: hidden;
  img {
    max-width: 100%;
  }

  * {
    white-space: unset;
  }

  ins,
  del {
    white-space: pre-wrap;
  }

  p,
  h1,
  h2,
  h3,
  h4,
  h5,
  h6 {
    margin-bottom: 1.5rem;
  }

  p:only-child {
    margin-bottom: 0;
  }

  blockquote {
    margin-inline-start: 0rem;
    padding-inline-start: 1rem;
    border-inline-start: solid 3px
      ${props => resourceTheme(props.theme).colors.bg2};
    color: ${props => resourceTheme(props.theme).colors.textLight};
  }

  code {
    font-family: Monaco, monospace;
    font-size: 0.8em;
  }

  :not(pre) > code {
    background-color: ${props => resourceTheme(props.theme).colors.bg1};
    padding: 0rem 0.2rem;
    font-family: Monaco, monospace;
    display: inline-flex;
    white-space: nowrap;
    overflow: auto;
    max-width: 100%;
  }

  pre {
    background-color: ${p => resourceTheme(p.theme).colors.bg1};
    padding: 0.5rem ${p => resourceTheme(p.theme).margin}rem;
    border-radius: ${p => resourceTheme(p.theme).radius};
    white-space: pre;
    overflow-x: auto;
  }

  table {
    margin-bottom: 1.5rem;
    width: 100%;
  }

  table,
  thead,
  tbody,
  th,
  td {
    border-collapse: collapse;
    padding: 0.5rem;

    border: 1px solid ${props => resourceTheme(props.theme).colors.bg2};
  }

  a {
    word-break: break-word;
  }

  ins,
  del {
    /* Ensure they don't break lines unless the text does */
    display: inline;
  }
`;

export default Markdown;
