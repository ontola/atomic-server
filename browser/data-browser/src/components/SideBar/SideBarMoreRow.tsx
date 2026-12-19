import { FaChevronDown } from 'react-icons/fa6';
import { styled } from 'styled-components';
import { SideBarItem } from './SideBarItem';

export function SideBarMoreRow({ onClick }: { onClick: () => void }) {
  return (
    <MoreItem
      as='button'
      type='button'
      data-testid='sidebar-more'
      onClick={onClick}
    >
      <FaChevronDown aria-hidden='true' />
      Show more
    </MoreItem>
  );
}

const MoreItem = styled(SideBarItem)`
  width: 100%;
  border: none;
  background: transparent;
  cursor: pointer;
  gap: 0.6rem;
  padding-left: 0.6rem;
  font: inherit;
  font-size: 0.9rem;
`;
