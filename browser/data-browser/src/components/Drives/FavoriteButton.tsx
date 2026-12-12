import { FaRegStar, FaStar } from 'react-icons/fa6';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import { useSavedDriveToggle } from '../../hooks/useSavedDriveToggle';

export function FavoriteButton({ subject }: { subject: string }) {
  const [isSaved, toggle] = useSavedDriveToggle(subject);
  const Icon = isSaved ? FaStar : FaRegStar;

  return (
    <IconButton
      type='button'
      color='main'
      aria-label='Save drive'
      aria-pressed={isSaved}
      title={isSaved ? 'Unsave drive' : 'Save drive'}
      onClick={toggle}
    >
      <Icon />
    </IconButton>
  );
}
