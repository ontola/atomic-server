import Markdown from '@tomic/resource-ui/components/datatypes/Markdown';
import { streamedBlocks } from './streamedBlocks';

type Props = Omit<React.ComponentProps<typeof Markdown>, 'maxLength'> & {
  /** More of the text is coming. */
  streaming?: boolean;
};

/**
 * Text a model wrote, in full. While it is being written only its last block
 * is read again: doing that to all of a long text froze the page.
 */
export const StreamedMarkdown = ({ text, streaming, ...props }: Props) =>
  (streaming ? streamedBlocks(text) : [text]).map((block, index) => (
    <Markdown key={index} {...props} text={block} maxLength={Infinity} />
  ));
