import { diffWordsWithSpace } from 'diff';
import { styled } from 'styled-components';
import { diffComponents } from '@tomic/resource-ui/components/datatypes/markdown/MarkdownDiff';

const Insert = diffComponents.ins ?? 'ins';
const Delete = diffComponents.del ?? 'del';

/** Reuse the diff colours, keeping the document's plain text literal. */
export function DocumentChanges({
  before,
  after,
}: {
  before: string;
  after: string;
}) {
  // Bound the comparison for large pastes. Fall back to the full replacement.
  const changes = diffWordsWithSpace(before, after, { maxEditLength: 1000 });

  return (
    <TextDiff>
      <h3>Document body</h3>
      {changes ? (
        changes.map((part, i) => {
          if (part.removed) return <Delete key={i}>{part.value}</Delete>;
          if (part.added) return <Insert key={i}>{part.value}</Insert>;

          return part.value;
        })
      ) : (
        <>
          <Delete>{before}</Delete>
          <Insert>{after}</Insert>
        </>
      )}
    </TextDiff>
  );
}

const TextDiff = styled.div`
  del + ins {
    margin-inline-start: 0.3em;
  }
`;
