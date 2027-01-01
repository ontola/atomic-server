import { Button } from '@tomic/ui/components/Button';
import { Row } from '@tomic/ui/components/Row';
import { plural } from '@tomic/resource-ui/helpers/plural';
import { useAIChanges } from '@tomic/resource-ui/components/AIChangesContext';

/** Opens the edits that wait for a review. Part of the chat, above its input. */
export const ReviewEditsButton: React.FC = () => {
  const { changes, showReview } = useAIChanges();
  if (changes.length === 0) return null;

  return (
    <Row justify='flex-end'>
      <Button subtle onClick={showReview}>
        Review {changes.length} {plural(changes.length, ['edit', 'edits'])}
      </Button>
    </Row>
  );
};
